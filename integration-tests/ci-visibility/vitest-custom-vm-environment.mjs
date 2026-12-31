import { builtinEnvironments } from 'vitest/runtime'

import { sum } from './vitest-tests/sum.mjs'

const { node } = builtinEnvironments

// Runs repository code before the VM context of the suite exists.
export default {
  ...node,
  name: 'tia-custom',
  async setupVM (options) {
    const environment = await node.setupVM(options)
    environment.getVmContext().customEnvironmentSum = sum(1, 2)
    return environment
  },
}
