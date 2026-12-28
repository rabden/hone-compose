import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'path';

const define = {
  'process.env.NODE_ENV': JSON.stringify('production'),
  'process.env': '{}',
};

export default defineConfig(() => {
  const isBackground = process.env.ENTRY === 'background';
  const isContent = process.env.ENTRY === 'content';
  const isBridge = process.env.ENTRY === 'bridge';

  if (isBridge) {
    return {
      define,
      build: {
        emptyOutDir: false,
        outDir: 'dist',
        minify: true,
        rollupOptions: {
          input: resolve(__dirname, 'src/content/main-world-bridge.ts'),
          output: {
            format: 'iife' as const,
            entryFileNames: 'main-world-bridge.js',
            codeSplitting: false,
          },
        },
      },
    };
  }

  if (isBackground) {
    return {
      define,
      build: {
        emptyOutDir: false,
        outDir: 'dist',
        minify: true,
        rollupOptions: {
          input: resolve(__dirname, 'src/background/service-worker.ts'),
          output: {
            format: 'es' as const,
            entryFileNames: 'background.js',
            codeSplitting: false,
          },
        },
      },
    };
  }

  if (isContent) {
    return {
      plugins: [react(), tailwindcss()],
      define,
      resolve: {
        alias: {
          '@': resolve(__dirname, './src'),
        },
      },
      build: {
        emptyOutDir: false,
        outDir: 'dist',
        minify: true,
        cssMinify: true,
        assetsInlineLimit: 100_000,
        rollupOptions: {
          input: resolve(__dirname, 'src/content/index.tsx'),
          output: {
            format: 'iife' as const,
            entryFileNames: 'content.js',
            codeSplitting: false,
          },
        },
      },
    };
  }

  return {
    plugins: [react(), tailwindcss()],
    define,
    resolve: {
      alias: {
        '@': resolve(__dirname, './src'),
      },
    },
    worker: {
      format: 'es' as const,
      rollupOptions: {
        output: {
          entryFileNames: '[name].js',
          chunkFileNames: 'assets/[name]-[hash].js',
        },
      },
    },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      minify: true,
      cssMinify: true,
      rollupOptions: {
        input: {
          popup: resolve(__dirname, 'popup.html'),
          options: resolve(__dirname, 'options.html'),
          onboarding: resolve(__dirname, 'onboarding.html'),
          offscreen: resolve(__dirname, 'offscreen.html'),
        },
        output: {
          entryFileNames: '[name].js',
          assetFileNames: 'assets/[name].[ext]',
          chunkFileNames: '[name].js',
        },
      },
    },
  };
});
