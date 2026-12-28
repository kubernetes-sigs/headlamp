---
title: i18n Internationalization / Localization
sidebar_label: Internationalization
sidebar_position: 5
---

Headlamp's internationalization uses the i18next, i18next-cli, and
react-i18next libraries.

Run `npm run i18n` from the frontend or app directory to extract keys. Each
directory updates its own namespaces, and removes keys that are no longer in its
source.

Catalogs are sorted by key, so strings added on different branches rarely conflict.
If `npm run i18n:check` reports a change after you edit a catalog by hand, run
`npm run i18n` again to restore the order.

Plugins use `headlamp-plugin i18n` instead. See [custom extraction
settings](../plugins/i18n.md#custom-extraction-settings) for how to configure it,
and how to replace an `i18next-parser` config.

## Default language, and locales

We started with an international English and that will be the fallback language.

Now we're starting with locales familiar to us and will accept
translations through GitHub.

## Browser based language detection

We use
[i18next-browser-languagedetector](https://github.com/i18next/i18next-browser-languageDetector#readme)

This can select the browser language through various means like through
cookies or the html language tag.

One way to change the locale is to use `?lng=en` in the URL.

Each detected code is mapped to the locale that serves it before one is picked,
so the first language in the browser list that Headlamp ships wins: `en-CH`
gives `en`, `de-CH` and `de-DE` give `de`, and `zh-HK` gives `zh-TW`. A
language already saved in the browser stays until the user picks another one.

## Lazy load locale files

Dynamic imports and the webpack code splitting feature we
load locale files from `src/i18n/locales/{{lng}}/{{ns}}.json`
where `{{lng}}` is the language code, and `{{ns}}` is the namespace.
