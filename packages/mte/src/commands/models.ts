import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Command } from './flags.ts'

/**
 * `mte models`: one `MTE_MODEL <agent> <id>` row per extra model id of `~/.mte/models.json`. The plugin runs this in
 * a terminal on the machine where a run happens and reads terminal rows, so each id gets its own short line.
 * Missing or invalid file prints nothing. Always exit 0.
 */
export const modelsCommand: Command = () => {
  try {
    const file: unknown = JSON.parse(readFileSync(join(homedir(), '.mte', 'models.json'), 'utf8'))
    if (typeof file !== 'object' || file === null || Array.isArray(file)) {
      return 0
    }
    for (const [agent, ids] of Object.entries(file)) {
      if (!/^[a-z0-9_-]+$/.test(agent) || !Array.isArray(ids)) {
        continue
      }
      for (const id of ids) {
        if (typeof id === 'string' && id !== '' && !/\s/.test(id)) {
          console.log(`MTE_MODEL ${agent} ${id}`)
        }
      }
    }
  } catch {
    // missing or invalid: nothing to list
  }
  return 0
}
