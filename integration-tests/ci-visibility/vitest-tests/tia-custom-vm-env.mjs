import vm from 'node:vm'

import { sum } from './sum.mjs'

export default {
  name: 'custom-vm',
  viteEnvironment: 'ssr',
  async setupVM () {
    const context = vm.createContext({
      __customVmEnvSum: sum(1, 2),
    })
    return {
      getVmContext () {
        return context
      },
      teardown () {},
    }
  },
  setup () {
    return { teardown () {} }
  },
}
