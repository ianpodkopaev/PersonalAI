export type AppLocale =
  | "en"
  | "ar"
  | "es"
  | "fa"
  | "he"
  | "id"
  | "ja"
  | "pl"
  | "ru"
  | "pt-BR"
  | "pt-PT"
  | "tr"
  | "zh-CN"
  | "zh-TW";

export type TranslationTree = {
  [key: string]: string | TranslationTree;
};
