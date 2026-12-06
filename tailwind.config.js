/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      colors: {
        win: {
          teal: "#008080",
          gray: "#c0c0c0",
          darkgray: "#808080",
          lightgray: "#dfdfdf",
          blue: "#000080",
          activeblue: "#1084d0",
          navy: "#000080",
          text: "#000000",
        },
      },
      fontFamily: {
        win: ['"MS Sans Serif"', '"Segoe UI"', "Tahoma", "sans-serif"],
        mono: ['"Courier New"', "monospace"],
      },
    },
  },
  plugins: [],
};
