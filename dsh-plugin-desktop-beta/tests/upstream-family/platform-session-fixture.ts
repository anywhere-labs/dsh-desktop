/** Account fixture for the platform-session publisher spec (dsh 0.2.2 account stream). */
import { DeepSeekAccount, type AccountView, type PlatformSession } from '@deepseek-ai/dsh-deepseek-account'

export const state: AccountView = {
  status: 'credential-stored', attempt: null,
  links: { usageUrl: 'https://platform.example/usage', topUpUrl: 'https://platform.example/top_up' },
}

export class Account extends DeepSeekAccount {
  getDeviceIdentity = async () => ({ osVersion: 'test-os' })
  fail = false
  identityChangesRequested = false
  ended = Promise.withResolvers<undefined>()
  reading = Promise.withResolvers<undefined>()
  finished = Promise.withResolvers<undefined>()
  read: () => Promise<PlatformSession | null> = async () => ({ origin: 'https://platform.example', userId: null, token: 'test' })
  override async getState() { return state }
  override async getProfile() { return null }
  override async getBalance() { return null }
  override async getUnnotifiedBonuses() { return null }
  override async ackBonusNotified() { return false }
  override async startSignIn() { return state }
  override async cancelSignIn() { return state }
  override async signOut() { return state }
  override async rejectToken() {}
  override async resolveToken() { return undefined }
  override async getPlatformSession() { this.reading.resolve(undefined); return this.read() }
  override async *watch(signal: AbortSignal, includeIdentityChanges = false) {
    this.identityChangesRequested = includeIdentityChanges
    const abort = () => { this.ended.resolve(undefined) }
    signal.addEventListener('abort', abort, { once: true })
    try {
      yield state
      await this.ended.promise
      if (this.fail) throw new Error('fixture subscription failure')
    } finally {
      signal.removeEventListener('abort', abort)
      this.finished.resolve(undefined)
    }
  }
}
