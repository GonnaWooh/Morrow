import { describe, expect, it, vi } from 'vitest';
import { en } from './locales/en';
import { es } from './locales/es';
import { pt } from './locales/pt';
import { ru } from './locales/ru';
import { ko } from './locales/ko';
import { t } from './index';

function collectKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeys(v as Record<string, unknown>, full));
    } else {
      keys.push(full);
    }
  }
  return keys;
}

describe('i18n locales', () => {
  it('has matching keys between en, es, pt and ko dictionaries', () => {
    const enKeys = collectKeys(en).sort();
    const esKeys = collectKeys(es).sort();
    const ptKeys = collectKeys(pt).sort();
    const koKeys = collectKeys(ko).sort();
    expect(esKeys).toEqual(enKeys);
    expect(ptKeys).toEqual(enKeys);
    expect(koKeys).toEqual(enKeys);
  });

  it('interpolates parameters correctly', () => {
    const result = t('home.dayStreak', { count: 7 }, 'en');
    expect(result).toBe('7 day streak');

    const resultEs = t('home.dayStreak', { count: 7 }, 'es');
    expect(resultEs).toBe('Racha de 7 días');

    const resultPt = t('home.dayStreak', { count: 7 }, 'pt');
    expect(resultPt).toBe('Sequência de 7 dias');

    const resultKo = t('home.dayStreak', { count: 7 }, 'ko');
    expect(resultKo).toBe('7일 연속');
  });

  it('translates common keys into spanish', () => {
    expect(t('common.cancel', undefined, 'en')).toBe('Cancel');
    expect(t('common.cancel', undefined, 'es')).toBe('Cancelar');
    expect(t('sidebar.today', undefined, 'es')).toBe('Hoy');
    expect(t('settings.general.title', undefined, 'es')).toBe('General');
  });

  it('translates common keys into portuguese', () => {
    expect(t('common.cancel', undefined, 'pt')).toBe('Cancelar');
    expect(t('common.save', undefined, 'pt')).toBe('Salvar');
    expect(t('sidebar.today', undefined, 'pt')).toBe('Hoje');
    expect(t('settings.title', undefined, 'pt')).toBe('Configurações');
    expect(t('settings.sections.appearance', undefined, 'pt')).toBe('Aparência');
  });

  it('translates common keys into korean', () => {
    expect(t('common.cancel', undefined, 'ko')).toBe('취소');
    expect(t('common.save', undefined, 'ko')).toBe('저장');
    expect(t('sidebar.today', undefined, 'ko')).toBe('오늘');
    expect(t('settings.title', undefined, 'ko')).toBe('설정');
    expect(t('settings.sections.appearance', undefined, 'ko')).toBe('화면 모양');
  });
});

describe('locale placeholders', () => {
  const valueAt = (obj: unknown, key: string): string =>
    key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown>)[part], obj) as string;
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

  it.each([
    ['ru', ru],
    ['ko', ko],
  ] as const)('%s matches English keys and placeholders', (_, locale) => {
    const keys = collectKeys(en);
    expect(collectKeys(locale).sort()).toEqual([...keys].sort());
    const wrong = keys.filter(
      (key) => placeholders(valueAt(locale, key)).join() !== placeholders(valueAt(en, key)).join(),
    );
    expect(wrong).toEqual([]);
  });

  it('uses Russian when picked', () => {
    expect(t('common.cancel', undefined, 'ru')).toBe('Отмена');
    expect(t('database.rows', { count: 5 }, 'ru')).toBe('Строк: 5');
  });
});

it.each([
  ['ko', 'ko'],
  ['ko-KR', 'ko'],
  ['kok-IN', 'en'],
  ['koi-RU', 'en'],
])('chooses the default language for %s', async (language, expected) => {
  vi.resetModules();
  vi.stubGlobal('navigator', { language });
  vi.stubGlobal('localStorage', { getItem: () => null });
  try {
    const { getPreferences } = await import('../platform/preferences');
    expect(getPreferences().locale).toBe(expected);
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
