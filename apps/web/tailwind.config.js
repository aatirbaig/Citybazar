/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./app/**/*.{ts,tsx}', './components/**/*.{ts,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      fontFamily: { sans: ['Inter', 'ui-sans-serif', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'sans-serif'], mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'] },
      fontSize: { xs: ['11.5px', '16px'], sm: ['13px', '19px'], base: ['14px', '21px'] },
      colors: { accent: { DEFAULT: '#4f46e5', fg: '#ffffff' } },
    },
  },
  plugins: [],
};
