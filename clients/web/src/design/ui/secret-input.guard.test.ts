import { ESLint } from "eslint";
import { expect, it } from "vitest";

const eslint = new ESLint();

async function violations(code: string, filePath = "src/features/example.tsx") {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages.filter((message) => message.ruleId === "secret/no-raw-password");
}

it("일반 칸과 공용 부품은 허용하고 직접 쓴 비밀번호 칸은 차단한다", async () => {
  const raw = `<><input type="password" /><Input type={'password'} />
    <Input type={show ? "text" : "password"} /><input {...{ type: "password" }} /></>`;
  expect(await violations(raw)).toHaveLength(4);
  expect(await violations(raw, "src/design/ui/secret-input.tsx")).toHaveLength(0);
  expect(await violations('<><Input type="email" /><SecretInput /></>')).toHaveLength(0);
});
