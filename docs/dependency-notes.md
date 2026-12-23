# Заметки о зависимостях и сборке

**Снимок:** 23 декабря 2026 года.

## Выбранные инструменты

- Electron `45.8.2` — версия desktop runtime в `package.json` и lockfile. Источник версий пакета: https://www.npmjs.com/package/electron
- electron-builder `26.18.0` — упаковка Windows NSIS. Источник версий пакета: https://www.npmjs.com/package/electron-builder
- Node.js workflow — Node 22; тесты выполняются встроенным `node:test`.
- Установка настроена как NSIS `oneClick: true`, per-user, x64. Установщик должен собираться на `windows-latest`, так как локальный Linux sandbox не имеет Wine.

## Проверка зависимостей

После установки с текущими `overrides` команда `npm audit` сообщила `found 0 vulnerabilities`. Это snapshot проверки npm advisory database для текущего lockfile, не независимый security-аудит приложения и не гарантия отсутствия уязвимостей. Повторять проверку при обновлении зависимостей и перед каждым пользовательским выпуском.

Использованы overrides для актуализации транзитивных build-time пакетов (в том числе `tar`, `plist`, `glob`, `minimatch`, `semver` и Electron signing helpers). Проверить совместимость overrides с Windows packaging workflow прежде, чем публиковать installer.

## Ограничения проверки

- Локальная Windows-сборка из Linux не завершилась: Electron Builder дошёл до NSIS и сообщил `wine process failed ENOENT`, поскольку Wine не установлен. Это не тест приложения на Windows.
- Windows CI workflow добавлен, но его сборка и чистая установка должны пройти отдельно.
- Installer пока без code-signing сертификата; Windows SmartScreen может предупреждать при запуске.
- `npm audit` не оценивает обработку данных, модельных ответов, encrypted vault design или безопасность репозитория в целом.
