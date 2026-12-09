import { filePathKey } from './utils.ts'
import type { Artifact } from '../types.ts'

export type SourceLocation = Readonly<{ line: number }>
export type PreviewFile = Artifact & { location?: SourceLocation }

export type PreviewState = {
  owner: string
  files: PreviewFile[]
  activePath: string | null
}

export const emptyPreviewState: PreviewState = {
  owner: '',
  files: [],
  activePath: null,
}

export type PreviewAction =
  | { type: 'open'; owner: string; file: PreviewFile }
  | { type: 'select' | 'close'; path: string }
  | { type: 'close-all' }

export function previewReducer(state: PreviewState, action: PreviewAction): PreviewState {
  switch (action.type) {
    case 'open': {
      const current = state.owner === action.owner ? state : emptyPreviewState
      const key = filePathKey(action.file.path)
      const index = current.files.findIndex(file => filePathKey(file.path) === key)
      const previous = current.files[index]
      const files = current.files.slice()
      if (previous) {
        files[index] = { ...previous, ...action.file, path: previous.path, location: action.file.location }
      } else {
        files.push(action.file)
      }
      return { owner: action.owner, activePath: previous?.path ?? action.file.path, files }
    }
    case 'select': {
      const exists = state.files.some(file => file.path === action.path)
      if (!exists) return state
      return { ...state, activePath: action.path }
    }
    case 'close': {
      const index = state.files.findIndex(file => file.path === action.path)
      if (index < 0) return state
      const files = state.files.filter(file => file.path !== action.path)
      if (!files.length) return emptyPreviewState
      return {
        ...state,
        files,
        activePath: state.activePath === action.path
          ? files[Math.min(index, files.length - 1)].path : state.activePath,
      }
    }
    case 'close-all':
      return emptyPreviewState
  }
}
