/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：系统语言和查表，见 tos_i18n.h。/ English: The system language and the lookup; see tos_i18n.h.
 */
#include "tos_i18n.h"

#include <string.h>

#include "tos_i18n_table.h"

static volatile int s_i18n_lang = TOS_LANG_ZH;

static const char* const I18N_CODES[TOS_LANG_COUNT] = {"zh", "en", "ja", "ko"};
static const char* const I18N_NAMES[TOS_LANG_COUNT] = {"中文", "English", "日本語", "한국어"};

tos_lang_t tos_lang(void) { return (tos_lang_t)s_i18n_lang; }

void tos_lang_set(tos_lang_t lang) {
    if ((int)lang >= 0 && lang < TOS_LANG_COUNT) s_i18n_lang = lang;
}

const char* tos_lang_code(tos_lang_t lang) { return (int)lang >= 0 && lang < TOS_LANG_COUNT ? I18N_CODES[lang] : "zh"; }

const char* tos_lang_name(tos_lang_t lang) { return (int)lang >= 0 && lang < TOS_LANG_COUNT ? I18N_NAMES[lang] : I18N_NAMES[0]; }

int tos_lang_parse(const char* code) {
    if (!code || !code[0] || !code[1]) return -1;
    for (int i = 0; i < TOS_LANG_COUNT; i++) {
        const char a = (char)(code[0] | 0x20), b = (char)(code[1] | 0x20);
        if (a == I18N_CODES[i][0] && b == I18N_CODES[i][1] && (!code[2] || code[2] == '-' || code[2] == '_')) return i;
    }
    return -1;
}

static const tos_i18n_entry_t* i18n_find(const char* zh) {
    int lo = 0, hi = TOS_I18N_COUNT - 1;
    while (lo <= hi) {
        const int mid = (lo + hi) / 2;
        const int c = strcmp(zh, TOS_I18N_TABLE[mid].zh);
        if (!c) return &TOS_I18N_TABLE[mid];
        if (c < 0) hi = mid - 1;
        else lo = mid + 1;
    }
    return NULL;
}

const char* tos_tr_exact(const char* zh, tos_lang_t lang) {
    if (!zh) return NULL;
    if (lang == TOS_LANG_ZH) return zh;
    if ((int)lang < 0 || lang >= TOS_LANG_COUNT) return NULL;
    const tos_i18n_entry_t* e = i18n_find(zh);
    const char* s = e ? e->tr[lang - 1] : NULL;
    return s && s[0] ? s : NULL;
}

const char* tos_tr(const char* zh) {
    const tos_lang_t lang = tos_lang();
    if (!zh || lang == TOS_LANG_ZH) return zh;
    const char* s = tos_tr_exact(zh, lang);
    if (!s && lang != TOS_LANG_EN) s = tos_tr_exact(zh, TOS_LANG_EN);
    return s ? s : zh;
}
