import { ApiError } from "../../lib/api";

/** 이 1:1은 새 말을 받지 않는다는 거절(ADR-0241 D6). 차단 · 떠남 · 멈춤이 모두 같은 답이고, 까닭은 어디에도 없다. */
export const DM_UNAVAILABLE = "dm_unavailable";
export const isDmUnavailable = (error: unknown): boolean => error instanceof ApiError && error.status === 409 && error.code === DM_UNAVAILABLE;
