import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hasAmdPciDevice, supportedTargets, rocmRequirements, rocmInstalled } from './amd.ts'

test('finds an AMD device among PNP ids', () => {
  const ids = 'PCI\\VEN_10DE&DEV_2484&SUBSYS_1\r\nPCI\\VEN_1002&DEV_7550&SUBSYS_2\r\n'
  assert.equal(hasAmdPciDevice(ids), true)
  assert.equal(hasAmdPciDevice('PCI\\VEN_10DE&DEV_2484\r\nROOT\\DISPLAY\\0000\r\n'), false)
  assert.equal(hasAmdPciDevice(''), false)
})

test('keeps only targets with a published device extra', () => {
  assert.deepEqual(supportedTargets(['gfx1201', 'gfx902', 'gfx90a', 'gfx90c']), ['gfx1201', 'gfx90a'])
})

test('builds one torch requirement with an extra per target', () => {
  assert.deepEqual(rocmRequirements(['gfx1201', 'gfx1036']), [
    'torch[device-gfx1201,device-gfx1036]==2.15.0+rocm10.2.0',
    'torchaudio==2.11.1+rocm10.2.0'
  ])
})

test('is installed only with a device package for every target', () => {
  const dists = {
    torch: '2.15.0+rocm10.2.0',
    torchaudio: '2.11.1+rocm10.2.0',
    'amd-torch-device-gfx1201': '2.15.0+rocm10.2.0'
  }
  assert.equal(rocmInstalled(['gfx1201'], dists), true)
  assert.equal(rocmInstalled(['gfx1100'], dists), false)
  assert.equal(rocmInstalled(['gfx1201'], { ...dists, torch: '2.5.1+cu121' }), false)
})
