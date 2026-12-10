// First-owner claim path helpers live in `@momo/core/features/auth/claimPath`
// so web and phone share the same entry classifier without duplicating rules.
export {
  CLAIM_PATH_PREFIX,
  isClaimPath,
  readClaimToken,
} from "@momo/core/features/auth/claimPath";
