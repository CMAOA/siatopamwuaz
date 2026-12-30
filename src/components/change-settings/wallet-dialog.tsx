import { Dialog } from '@headlessui/react'
import { useStore } from '@nanostores/react'
import QRCode from 'qrcode'
import { useEffect, useState } from 'react'
import { toast } from 'react-hot-toast'

import {
  encryptedWalletKeystoreAtom,
  legacyPlaintextKeyAtom,
  legacyPlaintextKeyRemovedAtom,
  unlockedWalletAtom,
  walletConnectAddressAtom,
  walletConnectProjectIdAtom,
  walletTypeAtom
} from '~/lib/atoms'
import { deleteLocalWallet, lockLocalWallet, unlockLocalWallet, createAndUnlockLocalWallet } from '~/lib/local-wallet'
import { openExternal } from '~/lib/open-external'
import {
  connectWallet,
  disconnectWallet,
  onPairingUri
} from '~/lib/wallet-connect'

export default function WalletDialog({
  open,
  onClose
}: {
  open: boolean
  onClose: () => void
}) {
  const projectId = useStore(walletConnectProjectIdAtom)
  const address = useStore(walletConnectAddressAtom)
  const walletType = useStore(walletTypeAtom)
  const encryptedKeystore = useStore(encryptedWalletKeystoreAtom)
  const unlockedWallet = useStore(unlockedWalletAtom)
  const legacyPlaintextRemoved = useStore(legacyPlaintextKeyRemovedAtom)
  const legacyPrivateKey = useStore(legacyPlaintextKeyAtom)

  const [qr, setQr] = useState('')
  const [uri, setUri] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [privateKeyInput, setPrivateKeyInput] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [unlockPassword, setUnlockPassword] = useState('')
  const [localBusy, setLocalBusy] = useState(false)

  useEffect(
    () =>
      onPairingUri((value) => {
        setUri(value)
        QRCode.toDataURL(value, { width: 280, margin: 2 }).then(setQr)
      }),
    []
  )

  const connect = async () => {
    setConnecting(true)
    try {
      await connectWallet()
      toast.success('Wallet connected')
      onClose()
    } catch (error) {
      toast((error as Error).message ?? 'Connection failed')
    } finally {
      setConnecting(false)
      setQr('')
      setUri('')
    }
  }

  const createLocalWallet = async () => {
    setLocalBusy(true)
    try {
      const keyToEncrypt = legacyPrivateKey || privateKeyInput
      const localAddress = await createAndUnlockLocalWallet(
        keyToEncrypt,
        newPassword,
        confirmPassword
      )
      legacyPlaintextKeyAtom.set('')
      legacyPlaintextKeyRemovedAtom.set(false)
      setPrivateKeyInput('')
      setNewPassword('')
      setConfirmPassword('')
      toast.success(`Encrypted local wallet unlocked: ${localAddress}`)
    } catch (error) {
      toast.error((error as Error).message ?? 'Could not encrypt local wallet')
    } finally {
      setLocalBusy(false)
    }
  }

  const unlock = async () => {
    setLocalBusy(true)
    try {
      const localAddress = await unlockLocalWallet(unlockPassword)
      setUnlockPassword('')
      toast.success(`Local wallet unlocked: ${localAddress}`)
    } catch (error) {
      toast.error((error as Error).message ?? 'Could not unlock local wallet')
    } finally {
      setLocalBusy(false)
    }
  }

  const connected = walletType === 'walletconnect' && address !== ''

  return (
    <Dialog open={open} onClose={onClose} className="relative z-50">
      <div className="fixed inset-0 bg-black/30" aria-hidden="true" />

      <div className="fixed inset-0 flex items-center justify-center overflow-y-auto p-4">
        <Dialog.Panel className="modal-box max-h-[90vh] overflow-y-auto">
          <h3 className="text-lg font-bold">Wallet</h3>

          <section className="mt-3 rounded-xl border border-gray-700 p-3">
            <h4 className="font-semibold">WalletConnect (phone approval)</h4>
            <p className="mt-1 text-sm text-gray-400">
              The private key stays in your phone wallet. Each bet and claim must be approved there.
            </p>

            {connected ? (
              <>
                <p className="my-3 break-all font-mono text-sm">{address}</p>
                <button
                  className="btn-outline btn w-full"
                  onClick={() => disconnectWallet()}
                >
                  Disconnect
                </button>
              </>
            ) : (
              <>
                <input
                  type="text"
                  className="input-bordered input mt-3 w-full"
                  placeholder="WalletConnect Project ID"
                  value={projectId}
                  onChange={(e) => walletConnectProjectIdAtom.set(e.target.value)}
                />
                <button
                  className="btn-link btn-xs btn px-0"
                  onClick={() => openExternal('https://dashboard.reown.com')}
                >
                  Get a free Project ID at dashboard.reown.com
                </button>

                <button
                  className="btn-primary btn mt-2 w-full"
                  disabled={!projectId.trim() || connecting}
                  onClick={connect}
                >
                  {connecting ? 'Waiting for your phone...' : 'Show QR code'}
                </button>

                {qr && (
                  <div className="mt-3 flex flex-col items-center">
                    <img src={qr} alt="WalletConnect QR code" />
                    <p className="text-sm">
                      Trust Wallet → Settings → WalletConnect → scan
                    </p>
                    <button
                      className="btn-ghost btn-xs btn"
                      onClick={() => navigator.clipboard.writeText(uri)}
                    >
                      Copy link instead
                    </button>
                  </div>
                )}
              </>
            )}
          </section>

          <details className="mt-4 rounded-xl border border-gray-700 p-3" open={!connected}>
            <summary className="cursor-pointer text-sm font-semibold">
              Unattended mode — encrypted local wallet
            </summary>
            <p className="mt-2 text-sm text-warning">
              No phone approval is needed after you unlock it. The encrypted keystore is stored only in this browser's local storage. The raw key is not saved, and the wallet is decrypted in memory only while this page is open and unlocked.
            </p>
            <p className="mt-1 text-xs text-gray-400">
              Use a separate wallet with a small balance. A password of at least 12 characters is required. A compromised browser, device, extension, or malicious script can still expose an unlocked wallet.
            </p>

            {legacyPlaintextRemoved && (
              <p className="mt-2 text-xs text-warning">
                An old unencrypted private key was moved into this page's temporary memory and removed from localStorage. Encrypt it below before closing or reloading this page; the temporary copy will not survive a reload.
              </p>
            )}

            {encryptedKeystore ? (
              unlockedWallet ? (
                <div className="mt-3 space-y-2">
                  <p className="text-xs text-success">Local wallet is unlocked</p>
                  <p className="break-all font-mono text-xs">{unlockedWallet.address}</p>
                  <button
                    className="btn-outline btn w-full"
                    onClick={() => {
                      lockLocalWallet()
                      toast.success('Local wallet locked. The bot has been stopped.')
                    }}
                  >
                    Lock wallet and stop bot
                  </button>
                  <button
                    className="btn-ghost btn-error btn w-full"
                    onClick={() => {
                      if (window.confirm('Delete the encrypted wallet from this browser? Make sure you have a separate secure backup of the key.')) {
                        deleteLocalWallet()
                        toast.success('Encrypted wallet deleted from this browser.')
                      }
                    }}
                  >
                    Delete encrypted wallet
                  </button>
                </div>
              ) : (
                <div className="mt-3 space-y-2">
                  <p className="text-xs text-gray-400">
                    An encrypted wallet is stored on this device. Enter its password to unlock it for this session.
                  </p>
                  <input
                    type="password"
                    autoComplete="current-password"
                    className="input-bordered input w-full"
                    placeholder="Wallet encryption password"
                    value={unlockPassword}
                    onChange={(e) => setUnlockPassword(e.target.value)}
                  />
                  <button
                    className="btn-warning btn w-full"
                    disabled={localBusy || !unlockPassword}
                    onClick={unlock}
                  >
                    {localBusy ? 'Unlocking…' : 'Unlock local wallet'}
                  </button>
                  <button
                    className="btn-ghost btn-error btn w-full"
                    onClick={() => {
                      if (window.confirm('Delete the encrypted wallet from this browser? Make sure you have a separate secure backup of the key.')) {
                        deleteLocalWallet()
                        toast.success('Encrypted wallet deleted from this browser.')
                      }
                    }}
                  >
                    Delete encrypted wallet
                  </button>
                </div>
              )
            ) : (
              <div className="mt-3 space-y-2">
                {legacyPrivateKey ? (
                  <p className="rounded-lg border border-warning p-2 text-xs">
                    A previous private key is available in this page's memory and will be encrypted locally when you continue. You do not need to paste it again.
                  </p>
                ) : (
                  <label className="block text-xs">
                    Private key (used locally only to create the encrypted keystore)
                    <input
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      className="input-bordered input mt-1 w-full"
                      placeholder="PRIVATE KEY"
                      value={privateKeyInput}
                      onChange={(e) => setPrivateKeyInput(e.target.value.trim())}
                    />
                  </label>
                )}
                <label className="block text-xs">
                  Encryption password (12+ characters)
                  <input
                    type="password"
                    autoComplete="new-password"
                    className="input-bordered input mt-1 w-full"
                    placeholder="Create encryption password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                  />
                </label>
                <label className="block text-xs">
                  Confirm encryption password
                  <input
                    type="password"
                    autoComplete="new-password"
                    className="input-bordered input mt-1 w-full"
                    placeholder="Repeat encryption password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                  />
                </label>
                <button
                  className="btn-outline btn-warning btn w-full"
                  disabled={
                    localBusy ||
                    !/^[0-9a-fA-F]{64}$/.test((legacyPrivateKey || privateKeyInput).replace(/^0x/i, '')) ||
                    newPassword.length < 12 ||
                    newPassword !== confirmPassword
                  }
                  onClick={createLocalWallet}
                >
                  {localBusy ? 'Encrypting locally…' : 'Encrypt and unlock local wallet'}
                </button>
              </div>
            )}
          </details>
        </Dialog.Panel>
      </div>
    </Dialog>
  )
}
