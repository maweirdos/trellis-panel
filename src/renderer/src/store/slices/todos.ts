import { api } from '@/api'
import type { AppSlice, TodosSlice } from '@/store/types'

export const todosSlice: AppSlice<TodosSlice> = (set, get) => {
  let request = 0
  const loadTodos = async (): Promise<void> => {
    const { snapshot, projectOpenRevision } = get()
    if (!snapshot) return
    const sequence = ++request
    const res = await api.todoList()
    const current = get()
    if (request !== sequence || current.projectOpenRevision !== projectOpenRevision ||
      current.snapshot?.meta.root !== snapshot.meta.root || current.snapshot.projectGeneration !== snapshot.projectGeneration) return
    if (res.ok && res.todos) set({ todos: res.todos })
  }

  return {
    todos: [],
    loadTodos,
    saveTodo: async (input) => {
      const res = await api.todoSave(input)
      if (res.ok && res.todo) {
        await loadTodos()
        get().pushToast({ kind: 'success', title: '待办已保存', body: res.todo.filePath })
        return true
      }
      get().pushToast({ kind: 'error', title: '保存待办失败', body: res.error })
      return false
    },
    deleteTodo: async (id) => {
      const res = await api.todoDelete(id)
      if (res.ok) {
        await loadTodos()
        get().pushToast({ kind: 'success', title: '待办已删除', body: id })
        return true
      }
      get().pushToast({ kind: 'error', title: '删除待办失败', body: res.error })
      return false
    }
  }
}
