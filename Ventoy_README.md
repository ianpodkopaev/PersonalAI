# PersonalAI Desktop для macOS

**Версия 0.7.7** — само-улучшающийся ИИ-ассистент с мультимессенджингом, инструментами и замкнутым циклом обучения.

---

## Установка (3 шага)

### Шаг 1: Откройте DMG
```bash
open PersonalAI-0.7.7.dmg
```

### Шаг 2: Перетащите в Applications
Откроется образ диска — перетащите **PersonalAI.app** в папку **Applications**

Или через терминал:
```bash
cp -R /Volumes/PersonalAI/PersonalAI.app /Applications/
```

### Шаг 3: Уберите карантин (если macOS заблокирует)
macOS скажет "повреждено" — это нормально, приложение не подписано сертификатом. Запустите:

```bash
xattr -d com.apple.quarantine /Applications/PersonalAI.app
open /Applications/PersonalAI.app
```

---

## Что если macOS всё ещё говорит "не открыть"?

Включите разрешение всех приложений:
```bash
sudo spctl --master-disable
```

Потом снова попробуйте запустить PersonalAI. Чтобы вернуть безопасность — включите обратно: `sudo spctl --master-enable`

---

## Системные требования

- macOS 13+ (Ventura и новее)
- Apple Silicon (M1, M2, M3, M4)
- Минимум 8 ГБ RAM

---

## Автообновления

Приложение автоматически проверяет обновления на GitHub Releases. Для включения зайдите в Настройки → About → включите "autoUpgrade".

Новая версия появится в репозитории [github.com/ianpodkopaev/PersonalAI/releases](https://github.com/ianpodkopaev/PersonalAI/releases).

---

## Лицензия

MIT © Nous Research
