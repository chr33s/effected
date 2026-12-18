export { UNSIGNABLE_HEADERS, UNSIGNED_PAYLOAD, guessServiceRegion } from "./canonical.ts"
export { SignError } from "./errors.ts"
export { AwsSigner, signedClient } from "./signer.ts"
export type {
  Credentials,
  SignedClientOptions,
  SignerConfigOptions,
  SignerDefaults,
  SignOptions,
  Signer
} from "./signer.ts"
