import localFont from 'next/font/local';

/**
 * Шрифтовая пара.
 *
 * Onest — весь интерфейс. Современный гротеск, нарисованный сразу с полной
 * кириллицей (а не дорисованной к латинице позже), с ровным ритмом и
 * различимыми в мелком кегле цифрами — по ним читают время занятия и цену.
 *
 * Unbounded — заголовки первого уровня и крупные акценты. Широкий
 * геометрический гротеск: те же плоские окончания и одинаковая толщина штриха,
 * что в логотипе академии, поэтому заголовок и знак читаются как одно
 * семейство. Мелким кеглем не набирается — на нём широкие пропорции только
 * мешают.
 *
 * Локальные файлы из Google Fonts содержат латиницу и кириллицу.
 * Лицензии SIL OFL лежат рядом; сборка не зависит от доступа к Google Fonts.
 *
 * Отказ от Playfair Display: антиква из презентации бренда рассчитана на
 * проектор, а расписание и формы читают с телефона.
 */
export const onest = localFont({
  src: './fonts/Onest.woff2',
  variable: '--font-onest',
  display: 'swap',
  weight: '400 700',
  fallback: ['system-ui', 'Segoe UI', 'Roboto', 'sans-serif'],
});

export const unbounded = localFont({
  src: './fonts/Unbounded.woff2',
  variable: '--font-unbounded',
  display: 'swap',
  weight: '300 500',
  fallback: ['system-ui', 'Segoe UI', 'sans-serif'],
});
