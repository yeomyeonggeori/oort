# OpenAPI 편집

`openapi.yaml`은 소비자가 읽는 단일 배포본이에요. 원문은 `openapi.parts/`에서 고쳐요.

- 허들 경로는 `paths/0040-huddles.yaml.part`, 전용 스키마는 `components/schemas/0040-huddles.yaml.part`에 있어요.
- 같은 경로의 메서드와 매개변수는 함께 둬요. 나머지 경로와 스키마는 허들 앞뒤 구간에 그대로 있어요. 공용 매개변수와 응답은 `components/shared.yaml.part`에서 고쳐요.
- `scripts/openapi_parts.py`의 `ORDER` 순서로 파일 사이에 빈 줄 하나를 넣어요. 각 파일의 들여쓰기와 끝 개행을 유지해요.

저장소 루트에서 Python 3과 PyYAML로 생성하고 확인해요. 변경한 조각과 갱신한 배포본을 함께 커밋해요.

```sh
python3 scripts/openapi_parts.py --write
python3 scripts/openapi_parts.py --check
```

병합할 때는 양쪽 원문이 모두 남았는지 먼저 확인해요. 조각이나 생성기에 충돌이 있으면 그 충돌부터 풀어요. 배포본은 위 명령으로 다시 만들고 두 변경이 모두 담겼는지 확인해요. 별도 명세인 `openapi.operator.yaml`과 `openapi.expressions.yaml`은 조립 대상에서 제외해요.
