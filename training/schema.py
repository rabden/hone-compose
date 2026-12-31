"""Canonical T1-Plus Factored Head Schema shared by data, training, export, and eval.

All label lists, sizes, morphological transform helpers, phrase/clarity rule tables,
explanation templates, and JSON serialization utilities live here so every script
under ``training/`` stays strictly aligned with the ONNX/TypeScript runtime contract.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

# ---------------------------------------------------------------------------
# Sequence & Context Packing Constants
# ---------------------------------------------------------------------------

CONTEXT_FORMAT = "[prev_<=24_tok] [SEP] [target] [SEP] [next_<=16_tok]"
MAX_PREV_TOKENS = 24
MAX_NEXT_TOKENS = 16
MAX_SEQ_LEN = 128
IGNORE_INDEX = -100

# ---------------------------------------------------------------------------
# Core Factored Head Labels (Inference Heads)
# ---------------------------------------------------------------------------

DETECT_LABELS: List[str] = ["OK", "ERR"]

OP_LABELS: List[str] = [
    "$KEEP",
    "$DELETE",
    "$PUNCT",
    "$TRANSFORM",
    "$REPLACE_LEX",
    "$APPEND_LEX",
    "$PHRASE_SPAN",
    "$CLARITY",
]

PUNCT_LABELS: List[str] = [
    "NONE",
    "$APPEND_,",
    "$APPEND_.",
    "$APPEND_?",
    "$APPEND_!",
    "$APPEND_;",
    "$APPEND_:",
    "$APPEND_'",
    "$REPLACE_,",
    "$REPLACE_.",
    "$REPLACE_;",
    "$REPLACE_:",
    "$DELETE_PUNCT",
    '$APPEND_"',
    "$APPEND_-",
    "$REPLACE_?",
]
assert len(PUNCT_LABELS) == 16

MORPH_LABELS: List[str] = [
    "NONE",
    # Casing (4)
    "$CASE_CAPITAL",
    "$CASE_LOWER",
    "$CASE_UPPER",
    "$CASE_TITLE",
    # Core Verb Inflections (20)
    "$VERB_VB_VBZ",
    "$VERB_VB_VBD",
    "$VERB_VB_VBN",
    "$VERB_VB_VBG",
    "$VERB_VBZ_VB",
    "$VERB_VBZ_VBD",
    "$VERB_VBZ_VBN",
    "$VERB_VBZ_VBG",
    "$VERB_VBD_VB",
    "$VERB_VBD_VBZ",
    "$VERB_VBD_VBN",
    "$VERB_VBD_VBG",
    "$VERB_VBN_VB",
    "$VERB_VBN_VBZ",
    "$VERB_VBN_VBD",
    "$VERB_VBN_VBG",
    "$VERB_VBG_VB",
    "$VERB_VBG_VBZ",
    "$VERB_VBG_VBD",
    "$VERB_VBG_VBN",
    # Common Spelling Suffix / Prefix Edits (22)
    "$SUFFIX_ADD_S",
    "$SUFFIX_ADD_ES",
    "$SUFFIX_ADD_D",
    "$SUFFIX_ADD_ED",
    "$SUFFIX_ADD_ING",
    "$SUFFIX_ADD_LY",
    "$SUFFIX_ADD_ER",
    "$SUFFIX_ADD_EST",
    "$SUFFIX_ADD_MENT",
    "$SUFFIX_ADD_TION",
    "$SUFFIX_ADD_NESS",
    "$SUFFIX_ADD_ABLE",
    "$SUFFIX_ADD_IBLE",
    "$SUFFIX_DROP_S",
    "$SUFFIX_DROP_ES",
    "$SUFFIX_DROP_D",
    "$SUFFIX_DROP_ED",
    "$SUFFIX_DROP_ING",
    "$SUFFIX_DROP_LY",
    "$SUFFIX_DROP_E",
    "$SUFFIX_Y_TO_IES",
    "$SUFFIX_Y_TO_IED",
    "$SUFFIX_IES_TO_Y",
    "$SUFFIX_IED_TO_Y",
    "$SUFFIX_E_TO_ING",
    "$SUFFIX_ING_TO_E",
    # Noun Number & Possessives (8)
    "$NOUN_S_PL",
    "$NOUN_PL_S",
    "$NOUN_POSS_S",
    "$NOUN_POSS_PL",
    "$NOUN_STRIP_POSS",
    "$NOUN_F_TO_VES",
    "$NOUN_VES_TO_F",
    "$NOUN_MAN_TO_MEN",
    # Contractions & Token Boundaries (8)
    "$CONTRACT_SPLIT",
    "$CONTRACT_JOIN_NEXT",
    "$CONTRACT_ADD_APOS_T",
    "$CONTRACT_ADD_APOS_S",
    "$CONTRACT_ADD_APOS_RE",
    "$CONTRACT_ADD_APOS_VE",
    "$CONTRACT_ADD_APOS_LL",
    "$CONTRACT_ADD_APOS_D",
    # Token Merge / Hyphen / Compounding (6)
    "$MERGE_NEXT",
    "$MERGE_HYPHEN",
    "$SPLIT_HYPHEN",
    "$TRIM_TRAILING_DUP",
    "$SWAP_IE_EI",
    "$SWAP_EI_IE",
    # Reserved deterministically to reach exactly 80 classes (5)
    "$MORPH_RESERVED_01",
    "$MORPH_RESERVED_02",
    "$MORPH_RESERVED_03",
    "$MORPH_RESERVED_04",
    "$MORPH_RESERVED_05",
]
# Guarantee deterministic size == 80.
MORPH_SIZE = 80
if len(MORPH_LABELS) < MORPH_SIZE:
    for _i in range(len(MORPH_LABELS), MORPH_SIZE):
        MORPH_LABELS.append(f"$MORPH_RESERVED_{_i:02d}")
elif len(MORPH_LABELS) > MORPH_SIZE:
    MORPH_LABELS = MORPH_LABELS[:MORPH_SIZE]
assert len(MORPH_LABELS) == MORPH_SIZE

# ---------------------------------------------------------------------------
# Lexical Head Vocabulary (Index 0 = "<NONE>")
# ---------------------------------------------------------------------------

LEX_SIZE = 1500

CORE_CLOSED_CLASS_WORDS: List[str] = [
    # Articles / determiners / quantifiers
    "a", "an", "the", "this", "that", "these", "those", "some", "any", "no",
    "every", "each", "either", "neither", "both", "all", "many", "much", "few",
    "fewer", "less", "little", "more", "most", "several", "another", "other", "such",
    # Pronouns
    "I", "i", "me", "my", "mine", "myself", "you", "your", "yours", "yourself",
    "he", "him", "his", "himself", "she", "her", "hers", "herself", "it", "its",
    "itself", "we", "us", "our", "ours", "ourselves", "they", "them", "their",
    "theirs", "themselves", "who", "whom", "whose", "which", "what", "when", "where",
    "why", "how", "there", "here", "one", "ones", "someone", "anyone", "everyone",
    "nobody", "something", "anything", "everything", "nothing",
    # Prepositions & conjunctions
    "in", "on", "at", "to", "for", "of", "with", "by", "from", "into", "onto",
    "about", "above", "below", "between", "among", "through", "during", "before",
    "after", "since", "until", "while", "because", "although", "though", "unless",
    "if", "as", "than", "then", "and", "or", "but", "nor", "so", "yet", "over",
    "under", "against", "within", "without", "around", "across", "toward", "towards",
    "near", "upon", "via", "per", "amongst", "despite", "besides", "except", "off",
    "up", "down", "out", "back", "away",
    # Auxiliaries / modals / copulas / high-frequency irregular verbs
    "am", "is", "are", "was", "were", "be", "been", "being",
    "have", "has", "had", "having", "do", "does", "did", "done", "doing",
    "will", "would", "can", "could", "shall", "should", "may", "might", "must",
    "go", "goes", "went", "gone", "going", "make", "makes", "made", "making",
    "get", "gets", "got", "gotten", "getting", "take", "takes", "took", "taken",
    "give", "gives", "gave", "given", "see", "sees", "saw", "seen",
    "know", "knows", "knew", "known", "think", "thinks", "thought",
    "come", "comes", "came", "run", "runs", "ran", "write", "writes", "wrote", "written",
    "read", "reads", "break", "breaks", "broke", "broken", "speak", "speaks", "spoke", "spoken",
    "choose", "chooses", "chose", "chosen", "begin", "begins", "began", "begun",
    "buy", "buys", "bought", "bring", "brings", "brought", "build", "builds", "built",
    "feel", "feels", "felt", "find", "finds", "found", "keep", "keeps", "kept",
    "leave", "leaves", "left", "send", "sends", "sent", "spend", "spends", "spent",
    "tell", "tells", "told", "say", "says", "said", "use", "uses", "used",
    "need", "needs", "needed", "want", "wants", "wanted", "work", "works", "worked",
    "seem", "seems", "seemed", "help", "helps", "helped", "try", "tries", "tried",
    "put", "puts", "set", "sets", "let", "lets", "become", "becomes", "became",
    "fall", "falls", "fell", "fallen", "lead", "leads", "led", "lose", "loses", "lost",
    "mean", "means", "meant", "meet", "meets", "met", "pay", "pays", "paid",
    "show", "shows", "showed", "shown", "teach", "teaches", "taught",
    "understand", "understands", "understood", "win", "wins", "won",
]

CORE_HOMOPHONES: List[str] = [
    "its", "it's",
    "their", "there", "they're",
    "your", "you're",
    "affect", "effect",
    "then", "than",
    "lose", "loose",
    "weather", "whether",
    "accept", "except",
    "advice", "advise",
    "quiet", "quite",
    "passed", "past",
    "who's", "whose",
    "to", "too", "two",
    "principal", "principle",
    "compliment", "complement",
    "stationary", "stationery",
    "ensure", "insure", "assure",
    "cite", "site", "sight",
    "break", "brake",
    "hear", "here",
    "know", "no",
    "piece", "peace",
    "right", "write",
    "allowed", "aloud",
    "alright", "already",
    "everyday", "every", "day",
    "farther", "further",
    "lay", "lie",
    "fewer", "less",
    "imply", "infer",
    "allude", "elude",
    "bare", "bear",
    "council", "counsel",
    "desert", "dessert",
    "elicit", "illicit",
    "led", "lead",
    "waist", "waste",
    "weak", "week",
    "by", "buy", "bye",
    "hole", "whole",
    "knew", "new",
    "knot", "not",
    "mail", "male",
    "plain", "plane",
    "rain", "reign", "rein",
    "role", "roll",
    "sail", "sale",
    "scene", "seen",
    "seam", "seem",
    "sole", "soul",
    "steal", "steel",
    "tail", "tale",
    "threw", "through",
    "wear", "where", "were", "we're",
]

CORE_CONTRACTIONS_MAP: Dict[str, str] = {
    "im": "I'm",
    "ive": "I've",
    "ill": "I'll",
    "id": "I'd",
    "dont": "don't",
    "doesnt": "doesn't",
    "didnt": "didn't",
    "cant": "can't",
    "wont": "won't",
    "isnt": "isn't",
    "arent": "aren't",
    "wasnt": "wasn't",
    "werent": "weren't",
    "hasnt": "hasn't",
    "havent": "haven't",
    "hadnt": "hadn't",
    "wouldnt": "wouldn't",
    "couldnt": "couldn't",
    "shouldnt": "shouldn't",
    "mustnt": "mustn't",
    "youre": "you're",
    "youve": "you've",
    "youll": "you'll",
    "youd": "you'd",
    "theyre": "they're",
    "theyve": "they've",
    "theyll": "they'll",
    "theyd": "they'd",
    "weve": "we've",
    "well": "we'll",
    "wed": "we'd",
    "thats": "that's",
    "whats": "what's",
    "heres": "here's",
    "theres": "there's",
    "wheres": "where's",
    "whos": "who's",
    "shes": "she's",
    "hes": "he's",
    "its": "it's",
    "lets": "let's",
    "aint": "isn't",
}

CORE_COMMON_FIX_WORDS: List[str] = [
    # Frequently misspelled / replaced target words for web/browser writing
    "definitely", "separate", "occurrence", "occurred", "receive", "believe",
    "achieve", "necessary", "accommodate", "recommend", "immediately", "government",
    "environment", "beginning", "calendar", "colleague", "committee", "conscience",
    "conscious", "different", "embarrass", "existence", "experience", "familiar",
    "finally", "foreign", "forward", "furthermore", "generally", "grateful",
    "guarantee", "happen", "height", "immediately", "independent", "instead",
    "interesting", "knowledge", "language", "library", "license", "maintenance",
    "manageable", "millennium", "mischievous", "noticeable", "occasionally",
    "opinion", "opportunity", "original", "parallel", "particular", "perform",
    "persistent", "personnel", "possession", "possible", "preferred", "presence",
    "probably", "process", "professional", "professor", "promise", "pronunciation",
    "publicly", "quality", "question", "really", "reference", "relevant",
    "remember", "repetition", "restaurant", "rhythm", "schedule", "sentence",
    "similar", "sincerely", "special", "strategy", "strength", "successful",
    "sufficient", "suggest", "summary", "surprise", "system", "temperature",
    "therefore", "thorough", "thought", "tomorrow", "truly", "unfortunately",
    "until", "usually", "vacuum", "valuable", "variety", "whether", "writing",
    "because", "before", "between", "business", "change", "clearly", "common",
    "company", "complete", "consider", "continue", "correct", "create", "current",
    "decision", "deploy", "describe", "design", "detail", "develop", "direct",
    "document", "during", "earlier", "easier", "easily", "effective", "efficient",
    "email", "enable", "enough", "entire", "error", "especially", "example",
    "existing", "expect", "explain", "feature", "feedback", "following", "format",
    "function", "future", "general", "given", "grammar", "great", "group", "handle",
    "however", "important", "improve", "include", "including", "increase", "index",
    "information", "initial", "input", "inside", "instance", "issue", "items",
    "large", "later", "launch", "level", "likely", "limit", "local", "logic",
    "longer", "major", "manual", "match", "maybe", "means", "memory", "message",
    "method", "missing", "model", "modern", "moment", "month", "multiple", "nearly",
    "network", "normal", "note", "notice", "number", "object", "often", "online",
    "option", "order", "output", "overall", "package", "paper", "parent", "parse",
    "parts", "pattern", "people", "percent", "period", "person", "phase", "place",
    "plans", "please", "point", "policy", "popular", "power", "present", "pretty",
    "price", "primary", "print", "private", "problem", "product", "program", "project",
    "prompt", "proper", "provide", "public", "purpose", "query", "quick", "quickly",
    "range", "rather", "ready", "reason", "recent", "record", "reduce", "region",
    "release", "remain", "remove", "repair", "repeat", "replace", "reply", "report",
    "request", "require", "result", "return", "review", "right", "route", "rules",
    "safety", "sample", "scale", "schema", "score", "screen", "script", "search",
    "second", "section", "secure", "select", "sense", "series", "server", "service",
    "session", "setting", "several", "share", "short", "should", "simple", "simply",
    "single", "since", "size", "small", "smart", "smooth", "social", "software",
    "solid", "solution", "source", "space", "specific", "speed", "stable", "stage",
    "start", "state", "static", "status", "steps", "still", "stock", "storage",
    "store", "story", "stream", "strict", "string", "strong", "struct", "style",
    "subject", "submit", "support", "sure", "switch", "syntax", "table", "target",
    "tasks", "team", "terms", "tests", "text", "thanks", "thing", "think", "third",
    "though", "thread", "three", "times", "title", "today", "token", "tools",
    "topic", "total", "track", "trade", "train", "trend", "trust", "types",
    "unable", "under", "unique", "units", "unless", "update", "upload", "upper",
    "usage", "useful", "users", "using", "valid", "value", "verify", "version",
    "video", "views", "visit", "voice", "volume", "watch", "water", "weekly",
    "weight", "window", "within", "words", "worker", "world", "worth", "would",
    "wrong", "years", "always", "already", "almost", "along", "actually", "literally",
    "never", "sometimes", "together", "against", "among", "around", "behind", "below",
    "beside", "beyond", "without", "within", "across", "towards", "toward",
    "cannot", "regarding", "supposed", "intents", "purposes", "a lot",
    "haven't", "hasn't", "hadn't", "weren't", "wasn't", "aren't", "isn't",
    "don't", "doesn't", "didn't", "can't", "won't", "wouldn't", "couldn't",
    "shouldn't", "mustn't", "I'm", "I've", "I'll", "I'd", "you're", "you've",
    "you'll", "you'd", "they're", "they've", "they'll", "they'd", "we're", "we've",
    "we'll", "we'd", "she's", "he's", "it's", "that's", "what's", "who's", "there's",
    "here's", "where's", "let's",
]


def build_lex_vocab(
    corpus_word_counts: Optional[Counter] = None,
    max_size: int = LEX_SIZE,
) -> List[str]:
    """Build deterministic lexical target vocabulary of exact size ``max_size``.

    Index 0 is always ``"<NONE>"``. Core closed-class words, homophones,
    contraction targets, and high-frequency fixes are seeded first, then
    remaining slots are filled by frequency from ``corpus_word_counts`` and
    finally deterministically padded with ``<LEX_PAD_XXXX>``.
    """
    vocab: List[str] = ["<NONE>"]
    seen = set(vocab)

    def _add(word: str) -> None:
        if len(vocab) >= max_size:
            return
        if word and word not in seen:
            vocab.append(word)
            seen.add(word)

    for w in CORE_CLOSED_CLASS_WORDS:
        _add(w)
    for w in CORE_HOMOPHONES:
        _add(w)
    for w in CORE_CONTRACTIONS_MAP.values():
        _add(w)
    for w in CORE_COMMON_FIX_WORDS:
        _add(w)

    if corpus_word_counts:
        for w, _count in corpus_word_counts.most_common():
            _add(w)
            if len(vocab) >= max_size:
                break

    idx = len(vocab)
    while len(vocab) < max_size:
        token = f"<LEX_PAD_{idx:04d}>"
        if token not in seen:
            vocab.append(token)
            seen.add(token)
        idx += 1

    return vocab[:max_size]


DEFAULT_LEX_VOCAB: List[str] = build_lex_vocab(max_size=LEX_SIZE)
assert len(DEFAULT_LEX_VOCAB) == LEX_SIZE and DEFAULT_LEX_VOCAB[0] == "<NONE>"

# ---------------------------------------------------------------------------
# Phrase-Span Rules (PHRASE_SIZE = 500, Index 0 = "NONE")
# ---------------------------------------------------------------------------

PHRASE_SIZE = 500

CORE_PHRASE_RULES: List[str] = [
    "could of->could have",
    "should of->should have",
    "would of->would have",
    "might of->might have",
    "must of->must have",
    "in regards to->regarding",
    "with regards to->regarding",
    "as regards to->regarding",
    "for all intensive purposes->for all intents and purposes",
    "each and every->every",
    "use to->used to",
    "suppose to->supposed to",
    "alot of->a lot of",
    "a lot of times->often",
    "irregardless of->regardless of",
    "by accidently->by accident",
    "on accident->by accident",
    "kind of sort of->somewhat",
    "escape goat->scapegoat",
    "damp squid->damp squib",
    "case and point->case in point",
    "nip it in the butt->nip it in the bud",
    "doggy dog world->dog-eat-dog world",
    "peak my interest->pique my interest",
    "peaked my interest->piqued my interest",
    "baited breath->bated breath",
    "deep seeded->deep-seated",
    "extract revenge->exact revenge",
    "first come, first serve->first come, first served",
    "for goodness sakes->for goodness' sake",
    "free reign->free rein",
    "hone in on->home in on",
    "in spite the fact->despite",
    "irregardless->regardless",
    "lack there of->lack thereof",
    "low hanging fruit->easy win",
    "make due->make do",
    "mute point->moot point",
    "old wise tale->old wives' tale",
    "one and the same->the same",
    "one in the same->one and the same",
    "per say->per se",
    "piece of mind->peace of mind",
    "point in case->case in point",
    "real quick->quickly",
    "right of passage->rite of passage",
    "should of been->should have been",
    "could of been->could have been",
    "would of been->would have been",
    "slight of hand->sleight of hand",
    "sneak peak->sneak peek",
    "statue of limitations->statute of limitations",
    "take for granite->take for granted",
    "tongue and cheek->tongue-in-cheek",
    "tow the line->toe the line",
    "try and->try to",
    "very first->first",
    "wait and see->wait",
    "wet my appetite->whet my appetite",
    "worst case Ontario->worst-case scenario",
    "wreck havoc->wreak havoc",
    "based off of->based on",
    "based off->based on",
    "different than->different from",
    "off of->off",
    "inside of->inside",
    "outside of->outside",
    "in back of->behind",
    "at about->about",
    "where at->where",
    "all of the sudden->all of a sudden",
    "on the contrary->instead",
    "more better->better",
    "most best->best",
    "more worse->worse",
    "most worst->worst",
    "more easier->easier",
    "more harder->harder",
    "more faster->faster",
    "more slower->slower",
    "less people->fewer people",
    "less items->fewer items",
    "less errors->fewer errors",
    "less words->fewer words",
    "amount of people->number of people",
    "amount of items->number of items",
    "amount of errors->number of errors",
    "between you and I->between you and me",
    "for you and I->for you and me",
    "with you and I->with you and me",
    "me and him->he and I",
    "me and her->she and I",
    "cannot be able to->cannot",
    "will be able to->can",
    "has got to->must",
    "have got to->must",
    "got to->must",
    "kind of a->somewhat of a",
    "sort of a->somewhat of a",
    "look forward to hear->look forward to hearing",
    "looking forward to see->looking forward to seeing",
    "thankyou->thank you",
    "aswell->as well",
    "incase->in case",
    "infact->in fact",
    "noone->no one",
    "eventhough->even though",
    "atleast->at least",
    "eachother->each other",
    "infront->in front",
    "alot->a lot",
    "nevermind->never mind",
    "afterall->after all",
    "upto->up to",
    "outof->out of",
    "inthe->in the",
    "ofthe->of the",
    "tothe->to the",
    "onthe->on the",
    "forthe->for the",
    "andthe->and the",
    "itis->it is",
    "dont know->don't know",
    "cant wait->can't wait",
    "didnt work->didn't work",
    "wont fix->won't fix",
    "is not able->cannot",
    "do not have to->need not",
    "prior to->before",
    "subsequent to->after",
    "in the event of->if",
    "in spite of->despite",
    "regardless of the fact that->even though",
    "on account of->because of",
    "owing to the fact that->because",
    "given the fact that->since",
    "with the exception of->except",
    "for the purpose of->for",
    "by means of->by",
    "in excess of->over",
    "a majority of->most",
    "a number of->several",
    "a total of->total",
    "until such time as->until",
    "at all times->always",
    "in close proximity to->near",
    "is indicative of->indicates",
    "has the ability to->can",
    "have the ability to->can",
    "make a decision->decide",
    "make an assumption->assume",
    "make a recommendation->recommend",
    "make an announcement->announce",
    "give consideration to->consider",
    "take into consideration->consider",
    "perform an analysis->analyze",
    "conduct an investigation->investigate",
    "reach a conclusion->conclude",
    "provide assistance->help",
    "offer assistance->help",
    "send a notification->notify",
    "put an emphasis on->emphasize",
    "place an emphasis on->emphasize",
    "have a discussion->discuss",
    "hold a meeting->meet",
    "raise an objection->object",
    "file a complaint->complain",
    "keep in mind->remember",
    "bear in mind->remember",
    "come to an agreement->agree",
    "come to a decision->decide",
    "take action->act",
    "take note of->note",
    "bring to an end->end",
    "call attention to->highlight",
    "give rise to->cause",
    "for a long period of time->for a long time",
    "in relation to->about",
    "with reference to->about",
    "in connection with->about",
    "on the subject of->about",
    "for the reason that->because",
    "in view of the fact that->because",
    "as a matter of fact->in fact",
    "in the near future->soon",
    "at the present time->currently",
    "during the course of->during",
    "in a timely manner->promptly",
    "on a regular basis->regularly",
    "on a daily basis->daily",
    "on a weekly basis->weekly",
    "on a monthly basis->monthly",
    "at the same time->simultaneously",
    "in the meantime->meanwhile",
    "for the most part->mostly",
    "to a certain extent->somewhat",
    "in many cases->often",
    "in some cases->sometimes",
    "in most cases->usually",
]


def build_phrase_rules(
    rule_counts: Optional[Counter] = None,
    max_size: int = PHRASE_SIZE,
) -> List[str]:
    """Build deterministic phrase-span rewrite rules of exact size ``max_size``.

    Index 0 is always ``"NONE"``. Each entry has format ``"source->target"``.
    """
    rules: List[str] = ["NONE"]
    seen = set(rules)

    def _add(rule: str) -> None:
        if len(rules) >= max_size:
            return
        if rule and "->" in rule and rule not in seen:
            rules.append(rule)
            seen.add(rule)

    for r in CORE_PHRASE_RULES:
        _add(r)

    if rule_counts:
        for r, _count in rule_counts.most_common():
            _add(r)
            if len(rules) >= max_size:
                break

    idx = len(rules)
    while len(rules) < max_size:
        token = f"RESERVED_PHRASE_{idx:03d}"
        if token not in seen:
            rules.append(token)
            seen.add(token)
        idx += 1

    return rules[:max_size]


PHRASE_RULES: List[str] = build_phrase_rules(max_size=PHRASE_SIZE)
assert len(PHRASE_RULES) == PHRASE_SIZE and PHRASE_RULES[0] == "NONE"

# ---------------------------------------------------------------------------
# Clarity / Conciseness Rules (Separate Opt-In Pillar, CLARITY_SIZE = 60)
# ---------------------------------------------------------------------------

CLARITY_SIZE = 60

CLARITY_RULES: List[str] = [
    "NONE",
    "in order to->to",
    "due to the fact that->because",
    "at this point in time->now",
    "revert back->revert",
    "past history->history",
    "future plans->plans",
    "free gift->gift",
    "end result->result",
    "repeat again->repeat",
    "very unique->unique",
    "completely destroyed->destroyed",
    "completely empty->empty",
    "completely full->full",
    "advance planning->planning",
    "added bonus->bonus",
    "actual fact->fact",
    "basic fundamentals->fundamentals",
    "close proximity->proximity",
    "collaborate together->collaborate",
    "consensus of opinion->consensus",
    "continue on->continue",
    "current status->status",
    "final outcome->outcome",
    "first began->began",
    "general consensus->consensus",
    "join together->join",
    "merge together->merge",
    "mutual cooperation->cooperation",
    "new innovation->innovation",
    "personal opinion->opinion",
    "plan ahead->plan",
    "postpone until later->postpone",
    "return back->return",
    "same exact->same",
    "sum total->total",
    "true fact->fact",
    "unexpected surprise->surprise",
    "usual custom->custom",
    "whether or not->whether",
    "in the event that->if",
    "despite the fact that->although",
    "it is important to note that->note that",
    "needless to say->clearly",
    "at this moment in time->now",
    "for the duration of->during",
    "in a manner similar to->like",
    "is able to->can",
    "are able to->can",
    "was able to->could",
    "were able to->could",
    "have a tendency to->tend to",
    "has a tendency to->tends to",
    "make use of->use",
    "take advantage of->use",
    "until the time that->until",
    "with the purpose of->to",
    "as a result of->because of",
    "in the process of->currently",
    "on account of the fact that->because",
]
assert len(CLARITY_RULES) == CLARITY_SIZE and CLARITY_RULES[0] == "NONE"

# ---------------------------------------------------------------------------
# Error Categories & Zero-Parameter 1-Line Explanation Templates
# ---------------------------------------------------------------------------

CATEGORY_LABELS: List[str] = [
    "NONE",
    "SPELLING",
    "MISSING_INTRO_COMMA",
    "PUNCTUATION",
    "COMMA_SPLICE",
    "SUBJECT_VERB",
    "VERB_TENSE",
    "NOUN_NUMBER",
    "ARTICLE_PREP",
    "HOMOPHONE",
    "CONTRACTION_CASE",
    "WORDY_PHRASE",
]
assert len(CATEGORY_LABELS) == 12

EXPLANATION_TEMPLATES: Dict[str, str] = {
    "NONE": "",
    "SPELLING": "Possible misspelling — check spelling of \"{orig}\".",
    "MISSING_INTRO_COMMA": "Add a comma after the introductory phrase.",
    "PUNCTUATION": "Check punctuation around \"{orig}\".",
    "COMMA_SPLICE": "Comma splice — use a semicolon, period, or conjunction.",
    "SUBJECT_VERB": "Subject and verb may not agree — use \"{fix}\".",
    "VERB_TENSE": "Verb form or tense looks inconsistent — try \"{fix}\".",
    "NOUN_NUMBER": "Singular/plural noun mismatch — use \"{fix}\".",
    "ARTICLE_PREP": "Check article or preposition usage — try \"{fix}\".",
    "HOMOPHONE": "Commonly confused word — did you mean \"{fix}\"?",
    "CONTRACTION_CASE": "Fix capitalization or missing apostrophe — use \"{fix}\".",
    "WORDY_PHRASE": "Consider tightening this phrase to \"{fix}\".",
}

# ---------------------------------------------------------------------------
# Auxiliary Training-Only Syntax Heads (Intermediate Layer L-2 / L-3)
# ---------------------------------------------------------------------------

AUX_UPOS_LABELS: List[str] = [
    "NONE",
    "ADJ",
    "ADP",
    "ADV",
    "AUX",
    "CCONJ",
    "DET",
    "INTJ",
    "NOUN",
    "NUM",
    "PART",
    "PRON",
    "PROPN",
    "PUNCT",
    "SCONJ",
    "SYM",
    "VERB",
    "X",
]
assert len(AUX_UPOS_LABELS) == 18

AUX_DEPREL_LABELS: List[str] = [
    "NONE",
    "ROOT",
    "acl",
    "acl:relcl",
    "advcl",
    "advmod",
    "amod",
    "appos",
    "aux",
    "aux:pass",
    "case",
    "cc",
    "ccomp",
    "compound",
    "conj",
    "cop",
    "csubj",
    "dep",
    "det",
    "discourse",
    "dislocated",
    "expl",
    "fixed",
    "flat",
    "goeswith",
    "iobj",
    "list",
    "mark",
    "nmod",
    "nmod:poss",
    "nsubj",
    "nsubj:pass",
    "nummod",
    "obj",
    "obl",
    "orphan",
    "parataxis",
    "punct",
    "reparandum",
    "xcomp",
]
assert len(AUX_DEPREL_LABELS) == 40

# ---------------------------------------------------------------------------
# Fast Lookup Indices
# ---------------------------------------------------------------------------

DETECT2ID: Dict[str, int] = {lbl: i for i, lbl in enumerate(DETECT_LABELS)}
OP2ID: Dict[str, int] = {lbl: i for i, lbl in enumerate(OP_LABELS)}
PUNCT2ID: Dict[str, int] = {lbl: i for i, lbl in enumerate(PUNCT_LABELS)}
MORPH2ID: Dict[str, int] = {lbl: i for i, lbl in enumerate(MORPH_LABELS)}
LEX2ID: Dict[str, int] = {lbl: i for i, lbl in enumerate(DEFAULT_LEX_VOCAB)}
PHRASE2ID: Dict[str, int] = {lbl: i for i, lbl in enumerate(PHRASE_RULES)}
CLARITY2ID: Dict[str, int] = {lbl: i for i, lbl in enumerate(CLARITY_RULES)}
CATEGORY2ID: Dict[str, int] = {lbl: i for i, lbl in enumerate(CATEGORY_LABELS)}
UPOS2ID: Dict[str, int] = {lbl: i for i, lbl in enumerate(AUX_UPOS_LABELS)}
DEPREL2ID: Dict[str, int] = {lbl: i for i, lbl in enumerate(AUX_DEPREL_LABELS)}


# ---------------------------------------------------------------------------
# Schema Serialization Container
# ---------------------------------------------------------------------------


@dataclass
class T1PlusSchema:
    """Serializable schema bundle exported alongside checkpoints and ONNX packs."""

    version: str = "1.0.0"
    context_format: str = CONTEXT_FORMAT
    max_prev_tokens: int = MAX_PREV_TOKENS
    max_next_tokens: int = MAX_NEXT_TOKENS
    max_seq_len: int = MAX_SEQ_LEN
    ignore_index: int = IGNORE_INDEX
    detect_labels: List[str] = field(default_factory=lambda: list(DETECT_LABELS))
    op_labels: List[str] = field(default_factory=lambda: list(OP_LABELS))
    punct_labels: List[str] = field(default_factory=lambda: list(PUNCT_LABELS))
    morph_labels: List[str] = field(default_factory=lambda: list(MORPH_LABELS))
    lex_vocab: List[str] = field(default_factory=lambda: list(DEFAULT_LEX_VOCAB))
    phrase_rules: List[str] = field(default_factory=lambda: list(PHRASE_RULES))
    clarity_rules: List[str] = field(default_factory=lambda: list(CLARITY_RULES))
    category_labels: List[str] = field(default_factory=lambda: list(CATEGORY_LABELS))
    explanation_templates: Dict[str, str] = field(
        default_factory=lambda: dict(EXPLANATION_TEMPLATES)
    )
    aux_upos_labels: List[str] = field(default_factory=lambda: list(AUX_UPOS_LABELS))
    aux_deprel_labels: List[str] = field(default_factory=lambda: list(AUX_DEPREL_LABELS))

    def to_dict(self) -> Dict[str, object]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: Dict[str, object]) -> "T1PlusSchema":
        return cls(**{k: v for k, v in data.items() if k in cls.__dataclass_fields__})


def default_schema() -> T1PlusSchema:
    return T1PlusSchema()


def save_schema(schema: T1PlusSchema, path: str | Path) -> Path:
    out_path = Path(path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(schema.to_dict(), indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return out_path


def load_schema(path: str | Path) -> T1PlusSchema:
    in_path = Path(path)
    data = json.loads(in_path.read_text(encoding="utf-8"))
    return T1PlusSchema.from_dict(data)


# ---------------------------------------------------------------------------
# Rule / Feature / Edit-Application Helpers
# ---------------------------------------------------------------------------


def parse_rule(rule: str) -> Optional[Tuple[str, str]]:
    """Split a ``'source->target'`` rule string, returning ``None`` for NONE/reserved."""
    if not rule or rule == "NONE" or "->" not in rule:
        return None
    src, tgt = rule.split("->", 1)
    return src.strip(), tgt.strip()


def format_explanation(category: str, orig: str = "", fix: str = "") -> str:
    """Render a crisp 1-line explanation using zero-parameter templates."""
    tmpl = EXPLANATION_TEMPLATES.get(category, "")
    if not tmpl:
        return ""
    return tmpl.format(orig=orig, fix=fix)


def compute_word_features(word: str, is_sent_start: bool = False) -> List[float]:
    """Return the 6-dim orthographic casing feature vector for uncased backbones.

    Layout: ``[is_lower, is_Title, is_UPPER, is_Mixed, is_sent_start, has_apostrophe]``
    """
    alpha = "".join(ch for ch in word if ch.isalpha())
    if not alpha:
        is_lower = is_title = is_upper = is_mixed = 0.0
    elif alpha.islower():
        is_lower, is_title, is_upper, is_mixed = 1.0, 0.0, 0.0, 0.0
    elif alpha.isupper() and len(alpha) >= 1:
        is_lower, is_title, is_upper, is_mixed = 0.0, 0.0, 1.0, 0.0
    elif alpha[0].isupper() and alpha[1:].islower():
        is_lower, is_title, is_upper, is_mixed = 0.0, 1.0, 0.0, 0.0
    else:
        is_lower, is_title, is_upper, is_mixed = 0.0, 0.0, 0.0, 1.0

    has_apos = 1.0 if ("'" in word or "\u2019" in word) else 0.0
    return [is_lower, is_title, is_upper, is_mixed, 1.0 if is_sent_start else 0.0, has_apos]


def pack_context(
    prev_words: Sequence[str],
    target_words: Sequence[str],
    next_words: Sequence[str],
    max_prev: int = MAX_PREV_TOKENS,
    max_next: int = MAX_NEXT_TOKENS,
) -> Tuple[List[str], List[int]]:
    """Pack ``[prev_<=24] [SEP] [target] [SEP] [next_<=16]`` and build ``target_mask``.

    Returns ``(tokens, target_mask)`` where ``target_mask[i] == 1`` strictly for
    tokens belonging to ``target_words``.
    """
    pv = list(prev_words[-max_prev:]) if max_prev > 0 else []
    nx = list(next_words[:max_next]) if max_next > 0 else []
    tg = list(target_words)
    tokens = pv + ["[SEP]"] + tg + ["[SEP]"] + nx
    mask = ([0] * len(pv)) + [0] + ([1] * len(tg)) + [0] + ([0] * len(nx))
    return tokens, mask


_TRAILING_PUNCT_RE = re.compile(r"([.,!?;:'\"-]+)$")


def apply_morph(word: str, morph_label: str) -> str:
    """Apply a deterministic morphological label to ``word``."""
    if morph_label in ("NONE", "") or morph_label.startswith("$MORPH_RESERVED_"):
        return word
    if morph_label == "$CASE_CAPITAL":
        return word.capitalize()
    if morph_label == "$CASE_LOWER":
        return word.lower()
    if morph_label == "$CASE_UPPER":
        return word.upper()
    if morph_label == "$CASE_TITLE":
        return word.title()
    if morph_label == "$SUFFIX_ADD_S":
        return word + "s"
    if morph_label == "$SUFFIX_ADD_ES":
        return word + "es"
    if morph_label == "$SUFFIX_ADD_D":
        return word + "d"
    if morph_label == "$SUFFIX_ADD_ED":
        return word + "ed"
    if morph_label == "$SUFFIX_ADD_ING":
        return word + "ing"
    if morph_label == "$SUFFIX_ADD_LY":
        return word + "ly"
    if morph_label == "$SUFFIX_DROP_S":
        return word[:-1] if word.endswith("s") and len(word) > 2 else word
    if morph_label == "$SUFFIX_DROP_ES":
        return word[:-2] if word.endswith("es") and len(word) > 3 else word
    if morph_label == "$SUFFIX_DROP_D":
        return word[:-1] if word.endswith("d") and len(word) > 2 else word
    if morph_label == "$SUFFIX_DROP_ED":
        return word[:-2] if word.endswith("ed") and len(word) > 3 else word
    if morph_label == "$SUFFIX_DROP_ING":
        return word[:-3] if word.endswith("ing") and len(word) > 4 else word
    if morph_label == "$SUFFIX_DROP_LY":
        return word[:-2] if word.endswith("ly") and len(word) > 3 else word
    if morph_label == "$SUFFIX_DROP_E":
        return word[:-1] if word.endswith("e") and len(word) > 2 else word
    if morph_label == "$SUFFIX_Y_TO_IES":
        return word[:-1] + "ies" if word.endswith("y") and len(word) > 2 else word
    if morph_label == "$SUFFIX_Y_TO_IED":
        return word[:-1] + "ied" if word.endswith("y") and len(word) > 2 else word
    if morph_label == "$SUFFIX_IES_TO_Y":
        return word[:-3] + "y" if word.endswith("ies") and len(word) > 3 else word
    if morph_label == "$SUFFIX_IED_TO_Y":
        return word[:-3] + "y" if word.endswith("ied") and len(word) > 3 else word
    if morph_label == "$SUFFIX_E_TO_ING":
        return word[:-1] + "ing" if word.endswith("e") and len(word) > 2 else word + "ing"
    if morph_label == "$SUFFIX_ING_TO_E":
        return word[:-3] + "e" if word.endswith("ing") and len(word) > 4 else word
    if morph_label == "$NOUN_S_PL":
        if word.endswith(("s", "x", "z", "ch", "sh")):
            return word + "es"
        if word.endswith("y") and len(word) > 1 and word[-2] not in "aeiou":
            return word[:-1] + "ies"
        return word + "s"
    if morph_label == "$NOUN_PL_S":
        if word.endswith("ies") and len(word) > 3:
            return word[:-3] + "y"
        if word.endswith("es") and len(word) > 3 and word[:-2].endswith(("s", "x", "z", "ch", "sh")):
            return word[:-2]
        return word[:-1] if word.endswith("s") and len(word) > 2 else word
    if morph_label == "$NOUN_POSS_S":
        return word + "'" if word.endswith("s") else word + "'s"
    if morph_label == "$NOUN_POSS_PL":
        return word + "'" if word.endswith("s") else word + "s'"
    if morph_label == "$NOUN_STRIP_POSS":
        return word[:-2] if word.endswith("'s") else (word[:-1] if word.endswith("'") else word)
    if morph_label == "$NOUN_F_TO_VES":
        if word.endswith("fe"):
            return word[:-2] + "ves"
        if word.endswith("f"):
            return word[:-1] + "ves"
        return word
    if morph_label == "$NOUN_VES_TO_F":
        return word[:-3] + "f" if word.endswith("ves") else word
    if morph_label == "$NOUN_MAN_TO_MEN":
        return word[:-3] + "men" if word.endswith("man") else word
    if morph_label == "$VERB_VB_VBZ":
        return apply_morph(word, "$NOUN_S_PL")
    if morph_label == "$VERB_VBZ_VB":
        return apply_morph(word, "$NOUN_PL_S")
    if morph_label == "$VERB_VB_VBD":
        return word + "d" if word.endswith("e") else (word[:-1] + "ied" if word.endswith("y") and len(word) > 1 and word[-2] not in "aeiou" else word + "ed")
    if morph_label == "$VERB_VBD_VB":
        return apply_morph(word, "$SUFFIX_DROP_ED")
    if morph_label == "$VERB_VB_VBG":
        return apply_morph(word, "$SUFFIX_E_TO_ING") if word.endswith("e") and not word.endswith("ee") else word + "ing"
    if morph_label == "$VERB_VBG_VB":
        return apply_morph(word, "$SUFFIX_DROP_ING")
    if morph_label == "$CONTRACT_ADD_APOS_T":
        return word[:-1] + "'t" if word.endswith("nt") else word
    if morph_label == "$CONTRACT_ADD_APOS_S":
        return word[:-1] + "'s" if word.endswith("s") and not word.endswith("'s") else word
    if morph_label == "$CONTRACT_ADD_APOS_RE":
        return word[:-2] + "'re" if word.endswith("re") else word
    if morph_label == "$CONTRACT_ADD_APOS_VE":
        return word[:-2] + "'ve" if word.endswith("ve") else word
    if morph_label == "$CONTRACT_ADD_APOS_LL":
        return word[:-2] + "'ll" if word.endswith("ll") else word
    if morph_label == "$CONTRACT_ADD_APOS_D":
        return word[:-1] + "'d" if word.endswith("d") else word
    if morph_label == "$SWAP_IE_EI":
        return word.replace("ie", "ei", 1)
    if morph_label == "$SWAP_EI_IE":
        return word.replace("ei", "ie", 1)
    if morph_label == "$TRIM_TRAILING_DUP":
        return word[:-1] if len(word) >= 2 and word[-1].lower() == word[-2].lower() else word
    return word


def apply_punct(word: str, punct_label: str) -> str:
    """Apply a punctuation head action to ``word``."""
    if not punct_label or punct_label == "NONE":
        return word
    if punct_label == "$DELETE_PUNCT":
        return _TRAILING_PUNCT_RE.sub("", word)
    if punct_label.startswith("$APPEND_"):
        return word + punct_label[len("$APPEND_"):]
    if punct_label.startswith("$REPLACE_"):
        repl = punct_label[len("$REPLACE_"):]
        if _TRAILING_PUNCT_RE.search(word):
            return _TRAILING_PUNCT_RE.sub(repl, word)
        return word + repl
    return word


def apply_edit_action(
    word: str,
    op_id: int,
    punct_id: int = 0,
    morph_id: int = 0,
    lex_id: int = 0,
    phrase_id: int = 0,
    clarity_id: int = 0,
    schema: Optional[T1PlusSchema] = None,
) -> Optional[str]:
    """Resolve factored head IDs on ``word`` into a concrete replacement string.

    Returns ``None`` if the predicted tuple would be an actionless no-op for an
    edit operation (callers must drop or reject such flags to keep actionless == 0).
    Returns ``""`` for a valid ``$DELETE``.
    """
    sc = schema or default_schema()
    op = sc.op_labels[op_id] if 0 <= op_id < len(sc.op_labels) else "$KEEP"
    if op == "$KEEP":
        return word
    if op == "$DELETE":
        return ""
    if op == "$PUNCT":
        pl = sc.punct_labels[punct_id] if 0 <= punct_id < len(sc.punct_labels) else "NONE"
        out = apply_punct(word, pl)
        return out if out != word else None
    if op == "$TRANSFORM":
        ml = sc.morph_labels[morph_id] if 0 <= morph_id < len(sc.morph_labels) else "NONE"
        out = apply_morph(word, ml)
        return out if out != word else None
    if op == "$REPLACE_LEX":
        if 0 < lex_id < len(sc.lex_vocab):
            tok = sc.lex_vocab[lex_id]
            if not tok.startswith("<LEX_PAD_") and tok != word:
                return tok
        return None
    if op == "$APPEND_LEX":
        if 0 < lex_id < len(sc.lex_vocab):
            tok = sc.lex_vocab[lex_id]
            if not tok.startswith("<LEX_PAD_"):
                return f"{word} {tok}"
        return None
    if op == "$PHRASE_SPAN":
        if 0 < phrase_id < len(sc.phrase_rules):
            parsed = parse_rule(sc.phrase_rules[phrase_id])
            if parsed is not None:
                return parsed[1]
        return None
    if op == "$CLARITY":
        if 0 < clarity_id < len(sc.clarity_rules):
            parsed = parse_rule(sc.clarity_rules[clarity_id])
            if parsed is not None:
                return parsed[1]
        return None
    return None


def validate_row_alignment(row: Dict[str, object], schema: Optional[T1PlusSchema] = None) -> List[str]:
    """Validate that a training JSONL row matches the canonical T1-Plus schema."""
    sc = schema or default_schema()
    errors: List[str] = []
    required_seq = [
        "words", "ops", "punct", "morph", "lex", "phrase", "clarity", "category", "detect"
    ]
    for key in required_seq:
        if key not in row:
            errors.append(f"missing key: {key}")
    if errors:
        return errors

    n = len(row["words"])  # type: ignore[arg-type]
    for key in required_seq[1:]:
        vals = row[key]
        if not isinstance(vals, list) or len(vals) != n:
            errors.append(f"length mismatch for {key}: expected {n}")

    if "complex_span" not in row:
        errors.append("missing key: complex_span")

    bounds = {
        "ops": len(sc.op_labels),
        "punct": len(sc.punct_labels),
        "morph": len(sc.morph_labels),
        "lex": len(sc.lex_vocab),
        "phrase": len(sc.phrase_rules),
        "clarity": len(sc.clarity_rules),
        "category": len(sc.category_labels),
        "detect": len(sc.detect_labels),
    }
    for key, upper in bounds.items():
        vals = row[key]
        if isinstance(vals, list):
            for i, v in enumerate(vals):
                if v == IGNORE_INDEX:
                    continue
                if not isinstance(v, int) or v < 0 or v >= upper:
                    errors.append(f"{key}[{i}]={v} out of range [0, {upper})")
                    break
    return errors


__all__ = [
    "CONTEXT_FORMAT",
    "MAX_PREV_TOKENS",
    "MAX_NEXT_TOKENS",
    "MAX_SEQ_LEN",
    "IGNORE_INDEX",
    "DETECT_LABELS",
    "OP_LABELS",
    "PUNCT_LABELS",
    "MORPH_LABELS",
    "MORPH_SIZE",
    "LEX_SIZE",
    "PHRASE_SIZE",
    "CLARITY_SIZE",
    "CATEGORY_LABELS",
    "EXPLANATION_TEMPLATES",
    "AUX_UPOS_LABELS",
    "AUX_DEPREL_LABELS",
    "DEFAULT_LEX_VOCAB",
    "PHRASE_RULES",
    "CLARITY_RULES",
    "CORE_CONTRACTIONS_MAP",
    "CORE_HOMOPHONES",
    "DETECT2ID",
    "OP2ID",
    "PUNCT2ID",
    "MORPH2ID",
    "LEX2ID",
    "PHRASE2ID",
    "CLARITY2ID",
    "CATEGORY2ID",
    "UPOS2ID",
    "DEPREL2ID",
    "T1PlusSchema",
    "default_schema",
    "save_schema",
    "load_schema",
    "build_lex_vocab",
    "build_phrase_rules",
    "parse_rule",
    "format_explanation",
    "compute_word_features",
    "pack_context",
    "apply_morph",
    "apply_punct",
    "apply_edit_action",
    "validate_row_alignment",
]
