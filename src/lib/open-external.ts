import { open } from '@tauri-apps/api/shell'

export const openExternal = async (url: string) => {
  try {
    await open(url)
  } catch {
    // Plain browser (no Tauri).
    window.open(url, '_blank', 'noreferrer')
  }
}
