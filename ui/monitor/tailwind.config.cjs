/** @type {import('tailwindcss').Config} */
module.exports = {
  content: {
    // This config is loaded from repo root during `vite build --config ...`,
    // so make paths relative to this config file, not process.cwd().
    relative: true,
    files: ['./index.html', './src/**/*.{ts,tsx,js,jsx}'],
  },
  theme: {
    extend: {},
  },
  plugins: [],
};
