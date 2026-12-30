/* AMD on windows, the electron-free part. ROCm torch comes from AMD's own
   index, where the kernels for each GPU architecture (gfx target) are a
   separate "device-gfxNNNN" extra of the torch package */
export const ROCM_INDEX = 'https://stable.repo.amd.com/rocm/whl-next/'
// AMD's pure-python GPU detector: names the gfx targets before torch exists
export const ROCM_BOOTSTRAP = 'rocm-bootstrap==0.3.0'

const TORCH = '2.15.0+rocm10.2.0'
const TORCHAUDIO = '2.11.1+rocm10.2.0'

// the device extras published for TORCH. Anything else must never reach pip:
// an unknown extra is only a warning there, so the CPU torch would be
// replaced by a ROCm build with no kernels for the card
const PUBLISHED = /^gfx(101[0-2]|103[0-6]|110[0-3]|115[0-3]|120[01]|908|90a)$/

/* takes PNPDeviceID lines, e.g. PCI\VEN_1002&DEV_7550&...; 1002 is the
   AMD/ATI vendor id */
export function hasAmdPciDevice(pnpIds: string): boolean {
  return /^PCI\\VEN_1002&/im.test(pnpIds)
}

export function supportedTargets(targets: string[]): string[] {
  return targets.filter((t) => PUBLISHED.test(t))
}

export function rocmRequirements(targets: string[]): string[] {
  const extras = targets.map((t) => `device-${t}`).join(',')
  return [`torch[${extras}]==${TORCH}`, `torchaudio==${TORCHAUDIO}`]
}

/* dists maps installed distribution names to versions. A card swapped for
   another generation shows up as a missing device package */
export function rocmInstalled(targets: string[], dists: Record<string, string>): boolean {
  return (
    dists.torch === TORCH &&
    dists.torchaudio === TORCHAUDIO &&
    targets.every((t) => dists[`amd-torch-device-${t}`] === TORCH)
  )
}
