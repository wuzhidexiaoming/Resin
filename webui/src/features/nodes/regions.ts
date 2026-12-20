import * as countries from "i18n-iso-countries";
import enLocale from "i18n-iso-countries/langs/en.json";
import zhLocale from "i18n-iso-countries/langs/zh.json";
import type { AppLocale } from "../../i18n/locale";
import { getCurrentLocale, isEnglishLocale } from "../../i18n/locale";

countries.registerLocale(enLocale);
countries.registerLocale(zhLocale);

export interface RegionOption {
    code: string;
    name: string;
    keywords: string[];
}

function getCountryLocale(locale?: AppLocale): "zh" | "en" {
    return isEnglishLocale(locale ?? getCurrentLocale()) ? "en" : "zh";
}

function collectKeywordList(code: string, zhAll: Record<string, string[]>, enAll: Record<string, string[]>): string[] {
    const seen = new Set<string>();
    const add = (value: string | undefined) => {
        if (!value) {
            return;
        }
        const trimmed = value.trim();
        if (!trimmed) {
            return;
        }
        const key = trimmed.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            result.push(trimmed);
        }
    };

    const result: string[] = [];
    add(code);
    add(countries.alpha2ToAlpha3(code));
    for (const item of zhAll[code] ?? []) {
        add(item);
    }
    for (const item of enAll[code] ?? []) {
        add(item);
    }
    return result;
}

export const getAllRegions = (locale?: AppLocale): RegionOption[] => {
    const names = countries.getNames(getCountryLocale(locale), { select: "official" });
    const zhAll = countries.getNames("zh", { select: "all" });
    const enAll = countries.getNames("en", { select: "all" });
    return Object.entries(names).map(([code, name]) => ({
        code,
        name: `${code} (${name})`,
        keywords: collectKeywordList(code, zhAll, enAll),
    })).sort((a, b) => a.code.localeCompare(b.code));
};

export const getRegionName = (code: string): string | undefined => {
    return countries.getName(code, getCountryLocale(), { select: "official" });
};
