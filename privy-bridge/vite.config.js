import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({
  plugins: [react()],
  define: {'process.env.NODE_ENV': '"production"', global: 'globalThis'},
  build: {lib: {entry: 'src/main.jsx', name: 'ClosedPrivy', formats: ['iife'], fileName: () => 'privy-bridge.js'}, outDir: 'dist', cssCodeSplit: false, minify: true,
    rollupOptions: {output: {inlineDynamicImports: true, banner: 'var process=globalThis.process||(globalThis.process={env:{NODE_ENV:"production"},browser:true,version:"",versions:{},nextTick:function(f){Promise.resolve().then(f)}});'}}},
});
