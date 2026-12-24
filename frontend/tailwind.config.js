/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    './pages/**/*.{js,ts,jsx,tsx,mdx}',
    './components/**/*.{js,ts,jsx,tsx,mdx}',
    './app/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  theme: {
    extend: {
      colors: {
        // WCAG 2.2 AA adjustments for small text (#1268): gray-500 on paper,
        // cyan/green/yellow-600 and stellar blues darkened one step.
        gray: { 500: '#5c6570' },
        cyan: { 600: '#0e7490' },
        green: { 600: '#15803d' },
        yellow: { 600: '#a16207' },
        stellar: {
          50: '#f0f9ff',
          100: '#e0f2fe',
          200: '#bae6fd',
          300: '#7dd3fc',
          400: '#38bdf8',
          500: '#0369a1',
          600: '#075985',
          700: '#0369a1',
          800: '#075985',
          900: '#0c4a6e',
        },
      },
    },
  },
  plugins: [],
};

