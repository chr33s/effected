/**
 * Phonological rewrites at token boundaries, ported from fbt / fbtee (MIT).
 *
 * Translators write shorthand next to a token, e.g. Turkish `{name}'(y)i`,
 * and the rules for the message's locale resolve it once the value is known
 * ("Ahmet'i", "Ayşe'yi"). Substituted values are wrapped in `\u0001`
 * markers so rules can see where a value starts and ends; the markers are
 * removed afterwards. (fbtee 6 dropped the markers, which left most of these
 * rules unable to match; this restores fbt's behaviour.)
 *
 * Rule syntax: `/regex/` keys and `$n` replacements; metaclasses such as
 * `_C` (consonant), `_V` (vowel), `_B` (word start) and `_E` (word end)
 * expand before compiling.
 */
import { localeHierarchy } from "./locale.ts"

export const TOKEN_MARKER = "\u0001"

interface RuleSet {
  readonly meta: ReadonlyArray<readonly [string, string]>
  readonly patterns: ReadonlyArray<readonly [string, string]>
}

const globalMeta: ReadonlyArray<readonly [string, string]> = [
  ["/_B/", String.raw`([.,!?\s]|^)`],
  ["/_E/", String.raw`([.,!?\s]|$)`]
]

const rewrites = new Map<string, RuleSet>([
  [
    "ar",
    {
      meta: [
        ["/_Delim/", "(\u0001\u200f)"],
        ["/_RTL/", "(([\u0590-\u05bf]|[\u05c0-\u07ff]))"]
      ],
      patterns: [
        [String.raw`/_RTL_Delim(\s*)_RTL/`, "$1\u0001$4$5"],
        ["/ة_Delim_RTL/", "ت\u0001$2"]
      ]
    }
  ],
  [
    "bg",
    {
      meta: [],
      patterns: [
        ["/_B(в|В) \u0001(в|В|ф|Ф)/", "$1$2ъв \u0001$3"],
        ["/_B(с|С) \u0001(с|С|з|З)/", "$1$2ъс \u0001$3"]
      ]
    }
  ],
  [
    "ca",
    {
      meta: [
        [
          "/_C/",
          "[b|c|d|f|g|h|j|k|l|m|n|p|q|r|s|t|v|w|x|y|z|B|C|D|F|G|H|J|K|L|M|N|P|Q|R|S|T|V|W|X|Y|Z]"
        ],
        ["/_V/", "[a|e|i|o|u|A|E|I|O|U]"]
      ],
      patterns: [
        ["/_Bo \u0001([Oo]|[Hh]o)/", "$1u \u0001$2"],
        ["/_By \u0001([Ii]|[Hh]i[^e])/", "$1e \u0001$2"]
      ]
    }
  ],
  [
    "da",
    {
      meta: [["/_U/", "(Ø|Å|Æ)"]],
      patterns: [
        ["/([A-Z]|[0-9]|_U)\u0001s_E/", "$1\u0001's$3"],
        ["/([szxSZX])\u0001s_E/", "$1\u0001'$2"]
      ]
    }
  ],
  [
    "de",
    {
      meta: [],
      patterns: [["/(ß|s|z|x)\u0001s_E/", "$1\u0001$2"]]
    }
  ],
  [
    "en",
    {
      meta: [],
      patterns: [["/\u0001(.*)('|&#039;)s\u0001(?:'|&#039;)s(.*)/", "\u0001$1$2s\u0001$3"]]
    }
  ],
  [
    "es",
    {
      meta: [],
      patterns: [
        ["/_Bo \u0001([Oo]|[Hh]o)/", "$1u \u0001$2"],
        ["/_By \u0001([Ii]|[Hh]i[^e])/", "$1e \u0001$2"]
      ]
    }
  ],
  [
    "nb",
    {
      meta: [],
      patterns: [["/([szx])\u0001s_E/", "$1\u0001'$2"]]
    }
  ],
  [
    "sk",
    {
      meta: [],
      patterns: [
        ["/_B(k|K) \u0001(g|k|G|K)/", "$1$2u \u0001$3"],
        ["/_B(s|z|S|Z) \u0001(s|š|z|ž|S|Š|Z|Ž)/", "$1$2o \u0001$3"],
        ["/_B(v|V) \u0001(f|v|F|V)/", "$1$2o \u0001$3"]
      ]
    }
  ],
  [
    "sv",
    {
      meta: [],
      patterns: [["/([szx])\u0001s_E/", "$1\u0001$2"]]
    }
  ],
  [
    "tr",
    {
      meta: [
        [
          "/_C/",
          "(ş|ç|b|c|d|f|g|ğ|h|j|k|l|m|n|p|q|r|s|t|v|w|x|y|z|B|C|D|F|G|Ğ|H|J|K|L|M|N|P|Q|R|S|T|V|W|X|Y|Z)"
        ],
        ["/_T/", "(ş|ç|p|t|k|s)"],
        ["/_V/", "(a|e|i|o|u|A|E|I|O|U|ä|ö|y|Ä|Ö|Y)"]
      ],
      patterns: [
        // normalise quotes, then vowel-harmony rules, then the generic fallbacks
        ["/(\u2018|\u2019)/", "'"],
        ["/&#039;/", "'"],
        ["/(_Cy)\u0001'\\(n\\)in_E/", "$1\u0001'nin$3"],
        ["/(_Cy)\u0001'\\(y\\)e_E/", "$1\u0001'ye$3"],
        ["/(_Cy)\u0001'\\(y\\)i_E/", "$1\u0001'yi$3"],
        ["/((a|ı|A|I)_C+)\u0001'\\(n\\)in_E/", "$1\u0001'ın$4"],
        ["/((a|ı|A|I)_C+)\u0001'\\(y\\)e_E/", "$1\u0001'a$4"],
        ["/((a|ı|A|I)_C+)\u0001'\\(y\\)i_E/", "$1\u0001'ı$4"],
        ["/((a|ı|A|I|u|o|U|O)_C*_T)\u0001'Da(ki|n|)_E/", "$1\u0001'ta$5$6"],
        ["/((a|ı|A|I|u|o|U|O)_C*)\u0001'Da(ki|n|)_E/", "$1\u0001'da$4$5"],
        ["/((a|ı|A|I|u|o|U|O)_C*)\u0001 de\\/da_E/", "$1\u0001 da$4"],
        ["/((e|i|E|İ)_C+)\u0001'\\(n\\)in_E/", "$1\u0001'in$4"],
        ["/((e|i|E|İ)_C+)\u0001'\\(y\\)e_E/", "$1\u0001'e$4"],
        ["/((e|i|E|İ)_C+)\u0001'\\(y\\)i_E/", "$1\u0001'i$4"],
        ["/((e|i|E|İ|ö|ü|Ö|Ü)_C*_T)\u0001'Da(ki|n|)_E/", "$1\u0001'te$5$6"],
        ["/((e|i|E|İ|ö|ü|Ö|Ü)_C*)\u0001'Da(ki|n|)_E/", "$1\u0001'de$4$5"],
        ["/((e|i|E|İ|ö|ü|Ö|Ü)_C*)\u0001 de\\/da_E/", "$1\u0001 de$4"],
        ["/((ö|ü|Ö|Ü)_C+)\u0001'\\(n\\)in_E/", "$1\u0001'ün$4"],
        ["/((ö|ü|Ö|Ü)_C+)\u0001'\\(y\\)e_E/", "$1\u0001'e$4"],
        ["/((ö|ü|Ö|Ü)_C+)\u0001'\\(y\\)i_E/", "$1\u0001'ü$4"],
        ["/([uoUO]_C+)\u0001'\\(n\\)in_E/", "$1\u0001'un$3"],
        ["/([uoUO]_C+)\u0001'\\(y\\)e_E/", "$1\u0001'a$3"],
        ["/([uoUO]_C+)\u0001'\\(y\\)i_E/", "$1\u0001'u$3"],
        ["/([uoUO])\u0001'\\(n\\)in_E/", "$1\u0001'nun$2"],
        ["/([uoUO])\u0001'\\(y\\)e_E/", "$1\u0001'ya$2"],
        ["/([uoUO])\u0001'\\(y\\)i_E/", "$1\u0001'yu$2"],
        ["/(a|ı|A|I)\u0001'\\(n\\)in_E/", "$1\u0001'nın$2"],
        ["/(a|ı|A|I)\u0001'\\(y\\)e_E/", "$1\u0001'ya$2"],
        ["/(a|ı|A|I)\u0001'\\(y\\)i_E/", "$1\u0001'yı$2"],
        ["/(e|i|E|İ)\u0001'\\(n\\)in_E/", "$1\u0001'nin$2"],
        ["/(e|i|E|İ)\u0001'\\(y\\)e_E/", "$1\u0001'ye$2"],
        ["/(e|i|E|İ)\u0001'\\(y\\)i_E/", "$1\u0001'yi$2"],
        ["/(ö|ü|Ö|Ü)\u0001'\\(n\\)in_E/", "$1\u0001'nün$2"],
        ["/(ö|ü|Ö|Ü)\u0001'\\(y\\)e_E/", "$1\u0001'ye$2"],
        ["/(ö|ü|Ö|Ü)\u0001'\\(y\\)i_E/", "$1\u0001'yü$2"],
        ["/\u0001'\\(n\\)in_E/", "\u0001'in$1"],
        ["/\u0001'\\(y\\)e_E/", "\u0001'e$1"],
        ["/\u0001'\\(y\\)i_E/", "\u0001'i$1"],
        ["/\u0001'Da(ki|n|)_E/", "\u0001'da$1$2"],
        ["/\u0001 de\\/da_E/", "\u0001 de$1"]
      ]
    }
  ]
])

/** One compiled rule: rewrites a whole piece of text. */
type Rule = (text: string) => string
const compiled = new Map<string, ReadonlyArray<Rule>>()

const unwrap = (rule: string): string => rule.slice(1, -1)

function compile(set: RuleSet | undefined): ReadonlyArray<Rule> {
  const meta = [...(set?.meta ?? []), ...globalMeta]
  const patterns: ReadonlyArray<readonly [string, string]> = [
    ...(set?.patterns ?? []),
    // `_` before a value lowercases it.
    [`/_${TOKEN_MARKER}([^${TOKEN_MARKER}]*)${TOKEN_MARKER}/`, "javascript"]
  ]
  return patterns.map(([rawPattern, rawReplacement]): Rule => {
    let pattern = rawPattern
    let replacement = rawReplacement
    for (const [metaclass, characterClass] of meta) {
      const name = new RegExp(unwrap(metaclass), "g")
      pattern = pattern.replaceAll(name, characterClass)
      replacement = replacement.replaceAll(name, characterClass)
    }
    const regexp = new RegExp(unwrap(pattern), "g")
    return replacement === "javascript"
      ? (text) => text.replaceAll(regexp, (match) => match.slice(1).toLowerCase())
      : (text) => text.replaceAll(regexp, replacement)
  })
}

function rulesFor(locale: string): ReadonlyArray<Rule> {
  let rules = compiled.get(locale)
  if (rules === undefined) {
    // Rules are per language; a tag or any parent may name them.
    const key = localeHierarchy(locale).find((tag) => rewrites.has(tag))
    rules = compile(key === undefined ? undefined : rewrites.get(key))
    compiled.set(locale, rules)
  }
  return rules
}

/** Apply `locale`'s rewrites to text whose values are wrapped in markers, then drop the markers. */
export function applyPhonologicalRules(text: string, locale: string): string {
  return rulesFor(locale)
    .reduce((result, rule) => rule(result), text)
    .replaceAll(TOKEN_MARKER, "")
}
