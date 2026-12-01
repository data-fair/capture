import assert from 'assert/strict'
import axios from 'axios'
import { describe, before, after, it } from 'node:test'
import * as server from '../api/server.ts'
import config from '#config'

const ax = axios.create({ baseURL: `http://localhost:${config.port}` })

describe('health', () => {
  before(async () => {
    await server.start()
  })
  after(async () => {
    await server.stop()
  })

  it('ping checks the browser and answers ok without cache', async () => {
    const res = await ax.get('/api/ping')
    assert.equal(res.status, 200)
    assert.equal(res.data, 'ok')
    assert.match(String(res.headers['cache-control']), /no-store/)
  })

  it('the ping is also served under the prefix of the public path', async () => {
    const res = await ax.get('/capture/api/ping')
    assert.equal(res.data, 'ok')
  })
})
