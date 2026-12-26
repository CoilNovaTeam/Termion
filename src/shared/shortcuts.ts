// Справка по горячим клавишам (F1). Один список для окна справки и для проверки в тестах:
// всё, что Termion забирает себе (см. RESERVED в hotkeys.ts), должно быть здесь.

export interface ShortcutRow {
  /** Равноценные варианты: «Ctrl+Shift+P». Слова в нижнем регистре — действия мышью. */
  keys: string[]
  what: string
  /** Уточнение мелким шрифтом. */
  note?: string
}

export interface ShortcutSection {
  id: string
  title: string
  rows: ShortcutRow[]
}

/** Настройки, от которых зависит, что делает мышь в терминале. */
export interface ShortcutOptions {
  copyOnSelect: boolean
  rightClickPaste: boolean
  confirmProd: boolean
}

export function shortcutSections(o: ShortcutOptions): ShortcutSection[] {
  const mouse: ShortcutRow[] = [{ keys: ['Ctrl+щелчок'], what: 'Открыть ссылку в браузере' }]
  if (o.copyOnSelect) mouse.push({ keys: ['выделение'], what: 'Сразу копирует выделенный текст' })
  mouse.push(
    o.rightClickPaste
      ? { keys: ['правый щелчок'], what: 'Скопировать выделенное, без выделения — вставить' }
      : { keys: ['правый щелчок'], what: 'Меню терминала' },
    { keys: ['перетащить файл'], what: 'Загрузить файл из Проводника в текущую папку сервера' }
  )
  return [
    {
      id: 'general',
      title: 'Основное',
      rows: [
        { keys: ['F1'], what: 'Эта справка' },
        { keys: ['Ctrl+P', 'Ctrl+Shift+P'], what: 'Палитра команд', note: 'вкладки, сессии, недавние файлы, макросы, действия' },
        { keys: ['Ctrl+K'], what: 'Поиск сессий' },
        { keys: ['Ctrl+Shift+N'], what: 'Новая сессия' },
        { keys: ['Ctrl+Shift+T'], what: 'Терминал компьютера' },
        { keys: ['Ctrl+,'], what: 'Настройки' },
        { keys: ['Esc'], what: 'Закрыть окно, меню или поиск' }
      ]
    },
    {
      id: 'tabs',
      title: 'Вкладки',
      rows: [
        { keys: ['Ctrl+Tab', 'Ctrl+PageDown'], what: 'Следующая вкладка' },
        { keys: ['Ctrl+Shift+Tab', 'Ctrl+PageUp'], what: 'Предыдущая вкладка' },
        { keys: ['Ctrl+Shift+W'], what: 'Закрыть вкладку' },
        { keys: ['Ctrl+Shift+D'], what: 'Дублировать вкладку' },
        { keys: ['Ctrl+Shift+R'], what: 'Переподключиться', note: 'в редакторе — перечитать файл с сервера, в службах — обновить список, в веб-панели — обновить страницу' }
      ]
    },
    {
      id: 'terminal',
      title: 'Терминал',
      rows: [
        { keys: ['Ctrl+C'], what: 'Копировать выделенное', note: 'без выделения — прервать команду, как обычно' },
        { keys: ['Ctrl+Shift+C', 'Ctrl+Insert'], what: 'Копировать выделенное' },
        {
          keys: ['Ctrl+V', 'Ctrl+Shift+V', 'Shift+Insert'],
          what: 'Вставить',
          note: o.confirmProd ? 'несколько строк на боевой сервер — после вопроса' : undefined
        },
        { keys: ['Ctrl+Shift+F'], what: 'Найти в выводе' },
        { keys: ['Enter', 'F3'], what: 'Следующее совпадение', note: 'в поиске' },
        { keys: ['Shift+Enter', 'Shift+F3'], what: 'Предыдущее совпадение', note: 'в поиске' },
        ...mouse
      ]
    },
    {
      id: 'editor',
      title: 'Редактор файлов',
      rows: [
        { keys: ['Ctrl+S'], what: 'Сохранить на сервер' },
        { keys: ['Ctrl+F'], what: 'Найти' },
        { keys: ['Ctrl+H'], what: 'Заменить' },
        { keys: ['F3', 'Shift+F3'], what: 'Следующее / предыдущее совпадение' },
        { keys: ['Ctrl+G'], what: 'Перейти к строке' },
        { keys: ['Ctrl+Z'], what: 'Отменить' },
        { keys: ['Ctrl+Y'], what: 'Повторить' },
        { keys: ['Ctrl+D'], what: 'Выделить следующее такое же слово' },
        { keys: ['Ctrl+/'], what: 'Закомментировать строки' },
        { keys: ['Alt+↑', 'Alt+↓'], what: 'Передвинуть строку' },
        { keys: ['Ctrl+Shift+K'], what: 'Удалить строку' },
        { keys: ['Alt+Z'], what: 'Перенос длинных строк' }
      ]
    },
    {
      id: 'web',
      title: 'Веб-панель',
      rows: [
        { keys: ['F5', 'Ctrl+R'], what: 'Обновить страницу' },
        { keys: ['Ctrl+F5', 'Ctrl+Shift+R'], what: 'Обновить, не беря из кэша' },
        { keys: ['Alt+←', 'Alt+→'], what: 'Назад / вперёд' },
        { keys: ['Ctrl+L', 'F6'], what: 'Перейти к строке адреса' },
        { keys: ['Ctrl+Shift+F'], what: 'Найти на странице' },
        { keys: ['Ctrl+=', 'Ctrl+−', 'Ctrl+0'], what: 'Крупнее / мельче / обычный размер' },
        { keys: ['Ctrl+колесо'], what: 'Масштаб страницы' }
      ]
    },
    {
      id: 'sessions',
      title: 'Список сессий',
      rows: [
        { keys: ['↑', '↓'], what: 'Выбрать сессию или папку' },
        { keys: ['→', '←'], what: 'Раскрыть / свернуть папку' },
        { keys: ['Enter'], what: 'Подключиться', note: 'в поиске — к первой найденной сессии' },
        { keys: ['F2'], what: 'Изменить' },
        { keys: ['Delete'], what: 'Удалить' }
      ]
    },
    {
      id: 'files',
      title: 'Файлы на сервере',
      rows: [
        { keys: ['Enter'], what: 'Открыть файл или папку' },
        { keys: ['Backspace'], what: 'На папку выше' },
        { keys: ['→', '←'], what: 'Раскрыть / свернуть папку' },
        { keys: ['Shift+↑', 'Shift+↓', 'Shift+щелчок'], what: 'Выделить подряд' },
        { keys: ['Ctrl+щелчок'], what: 'Добавить к выделению' },
        { keys: ['Ctrl+A'], what: 'Выделить всё' },
        { keys: ['F2'], what: 'Переименовать' },
        { keys: ['Delete'], what: 'Удалить' },
        { keys: ['F5'], what: 'Обновить' }
      ]
    },
    {
      id: 'palette',
      title: 'Палитра команд',
      rows: [
        { keys: ['↑', '↓'], what: 'Выбрать' },
        { keys: ['Enter'], what: 'Выполнить' },
        { keys: ['>'], what: 'В начале запроса — только действия и темы' }
      ]
    }
  ]
}

/** Части сочетания для показа: «Ctrl+Shift+P» → Ctrl, Shift, P. */
export function shortcutParts(keys: string): string[] {
  return keys.split('+')
}

/** Часть сочетания — действие мышью («щелчок»), а не клавиша. */
export function isMouseWord(part: string): boolean {
  return /^[а-яё]/.test(part)
}
