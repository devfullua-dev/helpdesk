import { TimeRange } from '@helpdesk/shared';

/** Seed vocabulary and fixed reference data. */

const weekdays = (start: string, end: string): TimeRange[][] => {
  const d = [{ start, end }];
  return [d, d, d, d, d, [], []];
};

export const TEAMS = [
  {
    name: 'Підтримка (Київ)',
    timezone: 'Europe/Kyiv',
    defaultLanguage: 'uk',
    weekly: weekdays('09:00', '18:00'),
    // Ukrainian public holidays (a selection), 2025–2027
    holidays: ['2025-01-01', '2025-03-08', '2025-06-28', '2025-08-24', '2025-12-25', '2026-01-01', '2026-03-09', '2026-06-29', '2026-08-24', '2026-12-25', '2027-01-01', '2027-03-08', '2027-03-29', '2027-06-28', '2027-08-24', '2027-12-25'],
  },
  {
    name: 'Білінг (Київ)',
    timezone: 'Europe/Kyiv',
    defaultLanguage: 'uk',
    weekly: [...weekdays('09:00', '18:00').slice(0, 5), [{ start: '10:00', end: '14:00' }], []],
    dayLengthMinutes: 540,
    holidays: ['2025-01-01', '2025-08-24', '2025-12-25', '2026-01-01', '2026-08-24', '2026-12-25', '2027-01-01', '2027-08-24', '2027-12-25'],
  },
  {
    name: 'Wsparcie (Warszawa)',
    timezone: 'Europe/Warsaw',
    defaultLanguage: 'pl',
    weekly: weekdays('08:00', '16:00'),
    holidays: ['2025-01-01', '2025-01-06', '2025-05-01', '2025-05-03', '2025-11-11', '2025-12-25', '2025-12-26', '2026-01-01', '2026-01-06', '2026-05-01', '2026-11-11', '2026-12-25', '2026-12-26', '2027-01-01', '2027-01-06', '2027-03-29', '2027-05-03', '2027-11-11', '2027-12-24', '2027-12-25'],
  },
  {
    name: 'Tech (Warszawa)',
    timezone: 'Europe/Warsaw',
    defaultLanguage: 'en',
    weekly: [
      [{ start: '09:00', end: '13:00' }, { start: '14:00', end: '18:00' }],
      [{ start: '09:00', end: '13:00' }, { start: '14:00', end: '18:00' }],
      [{ start: '09:00', end: '13:00' }, { start: '14:00', end: '18:00' }],
      [{ start: '09:00', end: '13:00' }, { start: '14:00', end: '18:00' }],
      [{ start: '09:00', end: '13:00' }, { start: '14:00', end: '18:00' }],
      [],
      [],
    ],
    holidays: ['2025-01-01', '2025-05-01', '2025-11-11', '2025-12-25', '2026-01-01', '2026-05-01', '2026-11-11', '2026-12-25', '2027-01-01', '2027-05-03', '2027-11-11', '2027-12-25'],
  },
] as const;

/** languages per team index (agent skills) */
export const TEAM_LANGUAGES: string[][] = [['uk', 'ru', 'en'], ['uk', 'en'], ['pl', 'en'], ['en', 'pl', 'uk']];

export const FIRST_NAMES = ['Олена', 'Андрій', 'Марія', 'Тарас', 'Ірина', 'Дмитро', 'Наталія', 'Остап', 'Софія', 'Богдан', 'Anna', 'Piotr', 'Katarzyna', 'Tomasz', 'Magdalena', 'Michał', 'John', 'Emma', 'Oliver', 'Mia'];
export const LAST_NAMES = ['Коваленко', 'Шевченко', 'Бондаренко', 'Мельник', 'Ткаченко', 'Кравченко', 'Олійник', 'Nowak', 'Kowalski', 'Wiśniewska', 'Wójcik', 'Kamińska', 'Smith', 'Brown', 'Taylor'];

export const SUBJECTS = [
  'Не приходить лист з підтвердженням', 'Подвійне списання коштів', 'Не можу увійти в акаунт', 'Повернення коштів за замовлення',
  'Помилка при оплаті карткою', 'Зміна тарифу', 'Рахунок-фактура для компанії', 'Не працює експорт звіту',
  'Problem z logowaniem', 'Faktura VAT za zamówienie', 'Zwrot pieniędzy', 'Błąd podczas płatności',
  'API returns 500 on export', 'Webhook is not delivered', 'Cannot reset password', 'Invoice address change',
  'Доставка затримується', 'Як змінити email', 'Synchronizacja nie działa', 'Integration token expired',
];

const WORDS_UK = 'замовлення оплата рахунок картка доставка акаунт пароль помилка сторінка повернення коштів тариф підписка звіт експорт інтеграція лист підтвердження номер клієнт менеджер термін компанія договір списання сума гривня телефон додаток налаштування доступ'.split(' ');
const WORDS_PL = 'zamówienie płatność faktura karta dostawa konto hasło błąd strona zwrot pieniędzy abonament raport eksport integracja wiadomość potwierdzenie numer klient termin firma umowa kwota telefon aplikacja ustawienia dostęp'.split(' ');
const WORDS_EN = 'order payment invoice card delivery account password error page refund subscription report export integration webhook token message confirmation number customer deadline company contract amount phone app settings access server timeout'.split(' ');
const GLUE_UK = 'будь ласка допоможіть не працює вже другий день після оновлення чому знову дякую за відповідь'.split(' ');

/** Deterministic phrase pool used to build message bodies (search has real vocabulary to hit). */
export function phrases(count: number): string[] {
  const pools = [WORDS_UK, WORDS_PL, WORDS_EN];
  const out: string[] = [];
  let seed = 42;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let i = 0; i < count; i++) {
    const pool = pools[i % 3]!;
    const len = 8 + Math.floor(rnd() * 14);
    const words: string[] = [];
    for (let w = 0; w < len; w++) {
      words.push(i % 3 === 0 && rnd() < 0.3 ? GLUE_UK[Math.floor(rnd() * GLUE_UK.length)]! : pool[Math.floor(rnd() * pool.length)]!);
    }
    const s = words.join(' ');
    out.push(s.charAt(0).toUpperCase() + s.slice(1) + '.');
  }
  return out;
}
