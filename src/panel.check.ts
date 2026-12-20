// `orca plugin check .`: renders the panel in each scenario, with the worker on a fake host.
import { defineCheck } from 'orca/testing'

export default defineCheck({
  noBot: {}
})
