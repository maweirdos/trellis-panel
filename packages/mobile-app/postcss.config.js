import tailwindcss from 'tailwindcss'
import autoprefixer from 'autoprefixer'
import { resolve } from 'node:path'

export default {
  plugins: [
    tailwindcss({ config: resolve(import.meta.dirname, 'tailwind.config.cjs') }),
    autoprefixer()
  ]
}
