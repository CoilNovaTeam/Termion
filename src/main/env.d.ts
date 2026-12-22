// Текст файла целиком (Vite «?raw»): так скрипт прокси попадает в сборку.
declare module '*?raw' {
  const content: string
  export default content
}
