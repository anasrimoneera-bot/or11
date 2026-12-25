/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        sidebar: '#1f2937',
        sidebarHover: '#374151',
        accent: '#f97316',
        // Stripe 风格：紫只用于行动 / 链接 / 选中态
        brand: {
          50: '#f5f4ff',
          100: '#ebe9ff',
          200: '#d6d3ff',
          300: '#b5b0ff',
          400: '#7a73ff',
          DEFAULT: '#635bff',
          600: '#5851ea',
          700: '#463fc4',
        },
        navy: { DEFAULT: '#0a2540', 800: '#0f2d4d', 700: '#163a5f' },
        haze: '#f6f9fc',
        cyan: { DEFAULT: '#00d4ff' },
        // 灰阶整体偏深海军蓝，正文不再是纯黑 / 中性灰
        gray: {
          50: '#f6f9fc',
          100: '#eef2f7',
          200: '#e3e8ee',
          300: '#cdd5df',
          400: '#8898aa',
          500: '#6b7c93',
          600: '#425466',
          700: '#32465a',
          800: '#1d3450',
          900: '#0a2540',
        },
      },
      fontSize: {
        '2xl': ['1.75rem', { lineHeight: '1.25' }],
      },
      fontFamily: {
        sans: ['Inter', '-apple-system', 'BlinkMacSystemFont', '"Segoe UI"', '"PingFang SC"', '"Microsoft YaHei"', '"Helvetica Neue"', 'Arial', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },
      boxShadow: {
        DEFAULT: '0 2px 10px rgba(10,37,64,0.06), 0 4px 20px rgba(10,37,64,0.04)',
        md: '0 4px 12px rgba(10,37,64,0.08), 0 8px 24px rgba(10,37,64,0.05)',
        'card-hover': '0 12px 30px rgba(10,37,64,0.08), 0 4px 10px rgba(10,37,64,0.04)',
        button: '0 2px 5px rgba(99,91,255,0.40), inset 0 1px 0 rgba(255,255,255,0.20)',
        'button-hover': '0 4px 10px rgba(99,91,255,0.40), inset 0 1px 0 rgba(255,255,255,0.20)',
        pressed: 'inset 0 2px 4px rgba(0,0,0,0.20)',
        solid: '0 1px 3px rgba(10,37,64,0.15), inset 0 1px 0 rgba(255,255,255,0.20)',
        secondary: '0 1px 2px rgba(10,37,64,0.06), 0 1px 1px rgba(10,37,64,0.04)',
        'secondary-hover': '0 2px 6px rgba(10,37,64,0.08), 0 1px 2px rgba(10,37,64,0.06)',
        'pressed-light': 'inset 0 1px 3px rgba(10,37,64,0.12)',
      },
    },
  },
  plugins: [],
};
