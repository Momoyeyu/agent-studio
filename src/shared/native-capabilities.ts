import type { NativeCapabilities } from './native-controls.ts'

// In-session and launch controls observed on the public CLIs (see the 0.9.0 observations). They are
// discovery context and launch data. Commands not listed here still work after a live observation.

export const CLAUDE_NATIVE: NativeCapabilities = {
  effort: { flag: '--effort' },
  unknown_command: 'rejected',
  commands: [
    {
      name: '/model',
      argument_hint: '<model>',
      description: 'Switch the model. A bare /model opens a picker.',
    },
    { name: '/effort', argument_hint: '<level>', description: 'Set the reasoning effort.' },
    { name: '/fast', argument_hint: '[on|off]', description: 'Toggle the fast tier.' },
  ],
  persistent_commands: [
    { name: '/model', effect: 'May save the model as the default for new Claude Code sessions.' },
    { name: '/effort', effect: 'May save the effort as the default for new Claude Code sessions.' },
  ],
}

export const CODEX_NATIVE: NativeCapabilities = {
  effort: { flag: '--config', key: 'model_reasoning_effort', aliases: ['-c'] },
  model_aliases: ['-m'],
  model_config: { flag: '--config', key: 'model', aliases: ['-c'] },
  unknown_command: 'rejected',
  commands: [
    {
      name: '/model',
      argument_hint: '[model] [--reasoning=<level>] [--speed=<tier>]',
      description:
        'Switch the model and reasoning effort in one line. A bare /model opens a picker.',
    },
    { name: '/status', description: 'Show the active model and settings.' },
    { name: '/fast', description: 'Toggle the fast service tier.' },
  ],
  persistent_commands: [
    { name: '/fast', effect: 'Saves the fast tier in the Codex configuration.' },
  ],
}

export const KIMI_NATIVE: NativeCapabilities = {
  swarm: { on: { KIMI_CODE_SWARM: '1' }, off: { KIMI_CODE_SWARM: '0' } },
  model_aliases: ['-m'],
  unknown_command: 'prompt',
  commands: [
    {
      name: '/model',
      argument_hint: '[alias]',
      description: 'Opens the model and thinking picker, which needs an explicit answer.',
    },
    {
      name: '/swarm',
      argument_hint: 'on|off',
      arguments: ['on', 'off'],
      description: 'Turn swarm mode on or off for this session.',
    },
    { name: '/status', description: 'Show the active model.' },
    { name: '/help', description: 'List the available commands.' },
  ],
  persistent_commands: [
    {
      name: '/model',
      effect:
        'Enter in the picker saves the choice to the Kimi configuration; Alt+S applies it to this session only.',
    },
  ],
}
