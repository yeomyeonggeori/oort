import type {ConnectMode} from '@momo/core/features/auth/connectModel';
import type {JoinPrefill} from '@momo/core/features/auth/deepLink';

// =============================================================================
// 초대 하나가 연결 화면의 두 칸(서버 · 초대 코드)에 하는 일 (ADR-0243 D9, #4253).
//
// 새 링크가 올 때마다 다시 채운다. 서버와 코드가 함께 든 초대는 두 칸을 모두 바꾼다. 손으로 친 칸도 그렇다: 가장 나중에 한 일이 그 링크를 연
// 것이고, 둘을 섞으면 이 초대의 코드가 다른 서버로 가서 멀쩡한 초대가 잘못됐다는 답이 온다.
//
// 하나만 든 링크는 손으로 친 칸을 지킨다. 비워 둔 칸은 친 칸이 아니고, 링크가 채운 것과 이 기기가 기억하던 것은 다음 링크에 자리를 내준다.
// 붙여 넣은 초대와 찍은 QR은 하나만 들었어도 친 칸을 바꾼다(`replace`). 다만 서버가 적히지 않은 코드는 서버 칸을 말하지 않는다.
// =============================================================================

export interface JoinFields {
  serverUrl: string;
  /** 서버 칸에 사람이 손으로 쳤는가. 링크나 기기가 채운 값은 아니다. */
  serverTyped: boolean;
  inviteCode: string;
  codeTyped: boolean;
}

export interface JoinFill extends JoinFields {
  /** 코드가 없는 링크(서버만)는 로그인 화면이다. */
  mode: ConnectMode;
  /** 두 칸이 모두 이 초대의 것인가. 그때만 두 칸 대신 서버 이름 하나로 보인다. */
  whole: boolean;
}

export function fillFromInvite(
  fields: JoinFields,
  invite: JoinPrefill,
  storedBase: string | null,
  replace = false,
): JoinFill {
  const whole = invite.serverUrl !== '' && invite.inviteCode !== '';
  const wins = replace || whole;
  const keepServer =
    fields.serverTyped && fields.serverUrl.trim() !== '' && !(wins && invite.serverUrl !== '');
  const keepCode = fields.codeTyped && fields.inviteCode.trim() !== '' && !wins;
  const serverUrl = keepServer ? fields.serverUrl : invite.serverUrl || (storedBase ?? '');
  const inviteCode = keepCode ? fields.inviteCode : invite.inviteCode;
  return {
    serverUrl,
    serverTyped: keepServer,
    inviteCode,
    codeTyped: keepCode,
    mode: invite.inviteCode === '' ? 'signIn' : 'join',
    whole,
  };
}
