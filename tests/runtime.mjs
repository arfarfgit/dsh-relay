import { spawn, spawnSync } from 'node:child_process'

/**
 * Runtime selection for the acceptance/browser suites. The runtime locations
 * are supplied through environment variables so no local install paths live in
 * the repository. Set RELAY_RUNTIME=0.3.0 to run the same suite against the
 * 0.3.0-rc.x app.asar runtime; the default is 0.2.2-rc.3.
 */
function required(name) {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`Set ${name} to run this suite against the selected runtime.`)
  return value
}

const selected = process.env.RELAY_RUNTIME === '0.3.0' || process.env.RELAY_RUNTIME === '030' ? '0.3.0' : '0.2.2'

export const runtime = selected === '0.3.0'
  ? {
      key: '0.3.0',
      id: '030',
      label: '0.3.0-rc.3',
      runtimeDir: process.env.RELAY_030_RUNTIME_DIR,
      executable: required('RELAY_030_EXECUTABLE'),
      cli: required('RELAY_030_CLI'),
      launcher: process.env.RELAY_030_LAUNCHER ?? null,
      env: { ELECTRON_RUN_AS_NODE: '1' },
    }
  : {
      key: '0.2.2',
      id: '022',
      label: '0.2.2-rc.3',
      runtimeDir: process.env.RELAY_022_RUNTIME_DIR,
      executable: required('RELAY_022_EXECUTABLE'),
      cli: required('RELAY_022_CLI'),
      launcher: null,
      env: {},
    }

export function runtimeEnv(base = process.env) {
  return { ...base, ...runtime.env }
}

export function runtimeArgs(args) {
  return ['--expose-internals', runtime.cli, ...args]
}

export function spawnRuntime(args, options = {}) {
  return spawn(runtime.executable, runtimeArgs(args), {
    ...options,
    env: runtimeEnv(options.env ?? process.env),
  })
}

export function runRuntimeSync(args, options = {}) {
  return spawnSync(runtime.executable, runtimeArgs(args), {
    ...options,
    env: runtimeEnv(options.env ?? process.env),
  })
}
