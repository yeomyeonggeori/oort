import { ExternalLink } from "lucide-react";
import { Button } from "@/design/ui/button";
import { CONSOLE_BILLING, limitsCompanyOf } from "@momo/core/features/settings/keyLimits";

// =============================================================================
// 키 줄 아래의 「콘솔에서 크레딧 보기」 링크 한 줄 (#4110).
//
// Anthropic·OpenAI는 일반 API 키로 잔액·한도를 알려 주지 않는다. 그래서 oort는 숫자를 보이지
// 않고(공급사 숫자·oort 추정·월 크레딧 입력을 걷었다), 정확한 잔액이 있는 공급사 결제 화면으로만
// 보낸다. 모르는 주소(사내 프록시 등)는 보낼 곳이 없으니 아무것도 그리지 않는다.
//
// 모양은 밑줄 글이 아니라 조용한 단추(`ghost`) + 바깥 표시 아이콘이다(시안 10 H4, #6741). 가는 곳 · 글은 그대로다.
// =============================================================================

export function KeyConsoleLink({ testId, baseUrl, label }: { testId: string; baseUrl: string; label?: string }) {
  const company = limitsCompanyOf(baseUrl);
  if (company === null) return null;
  const link = CONSOLE_BILLING[company];
  return (
    <Button asChild variant="ghost" size="sm" className="tap-target w-max">
      <a href={link.url} target="_blank" rel="noopener noreferrer" data-testid={testId}>
        {label ?? link.label}
        <ExternalLink aria-hidden="true" />
      </a>
    </Button>
  );
}
