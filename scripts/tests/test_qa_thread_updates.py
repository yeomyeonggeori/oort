#!/usr/bin/env python3
"""Regression & negative/positive control suite for #7510 QA thread updates."""

from __future__ import annotations

import json
import os
import re
import stat
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import qa_thread_updates_sim as sim  # noqa: E402

WS_ID = "00000000-0000-4000-8000-000000000001"
OTHER_WS_ID = "00000000-0000-4000-8000-000000000002"
QA_CH = "00000000-0000-4000-8000-000000000010"
OTHER_CH = "00000000-0000-4000-8000-000000000020"
AGENT_ID = "00000000-0000-4000-8000-000000000099"
USER_A = "00000000-0000-4000-8000-000000000101"
USER_B = "00000000-0000-4000-8000-000000000102"


def dt(y: int, mo: int, d: int, h: int, mi: int = 0) -> datetime:
    return datetime(y, mo, d, h, mi, tzinfo=ZoneInfo("Asia/Seoul"))


class QaThreadUpdatesTest(unittest.TestCase):
    def _make_env(
        self,
        *,
        ledger_path: Path | None = None,
        approved_channels: set[str] | None = None,
    ) -> tuple[sim.MockAgentPort, sim.QaThreadUpdateRunner]:
        port = sim.MockAgentPort(
            WS_ID,
            AGENT_ID,
            approved_channels or {QA_CH},
        )
        runner = sim.QaThreadUpdateRunner(
            port,
            allowed_workspace_id=WS_ID,
            allowed_channel_id=QA_CH,
            ledger_path=ledger_path,
        )
        return port, runner

    def test_01_intake_once_and_no_work_item_stops_after_intake(self) -> None:
        port, runner = self._make_env()
        root = port.seed_message(QA_CH, USER_A, "사이드바가 접히지 않아요")
        n = runner.poll_and_intake(dt(2026, 12, 16, 10, 0))
        self.assertEqual(n, 1)
        replies = port.agent_replies_for_root(QA_CH, root.message_id)
        self.assertEqual(len(replies), 1)
        self.assertEqual(replies[0].root_id, root.message_id)
        self.assertEqual(replies[0].channel_id, QA_CH)

        # Without a linked work item, 17:00 stage/release updates emit 0 replies.
        runner.submit_fact(
            sim.DailyFactInput(root.message_id, dt(2026, 12, 16, 15, 0), stage="planned")
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 16, 17, 0)), 0)
        self.assertEqual(len(port.agent_replies_for_root(QA_CH, root.message_id)), 1)

    def test_02_existing_4290_reply_not_duplicated(self) -> None:
        port, runner = self._make_env()
        root = port.seed_message(QA_CH, USER_A, "기존 #4290 접수 완료 스레드")
        # Simulate an existing #4290 intake reply already present in the thread.
        port.seed_message(
            QA_CH,
            AGENT_ID,
            "접수 완료했어요.",
            author_kind="agent",
            root_id=root.message_id,
            enqueue_inbox=False,
        )
        posted = runner.poll_and_intake(dt(2026, 12, 16, 10, 0))
        self.assertEqual(posted, 0)
        self.assertEqual(len(port.agent_replies_for_root(QA_CH, root.message_id)), 1)
        self.assertTrue(runner.threads[root.message_id].intake_sent)

    def test_03_self_reply_and_build_announcement_excluded(self) -> None:
        port, runner = self._make_env()
        port.seed_message(QA_CH, AGENT_ID, "에이전트가 쓴 안내", author_kind="agent")
        port.seed_message(
            QA_CH,
            USER_A,
            "[업데이트 소식] v0.1.99 변경 안내",
            is_build_announcement=True,
        )
        port.seed_message(QA_CH, USER_A, "업데이트 소식: 폰 빌드 3999 올라갔어요")
        posted = runner.poll_and_intake(dt(2026, 12, 16, 10, 0))
        self.assertEqual(posted, 0)
        self.assertEqual(len(runner.threads), 0)

    def test_04_duplicate_report_consolidates_with_zero_extra_replies(self) -> None:
        port, runner = self._make_env()
        orig = port.seed_message(QA_CH, USER_A, "알림 배지 숫자 오류")
        self.assertEqual(
            runner.poll_and_intake(
                dt(2026, 12, 16, 10, 0),
                bindings={orig.message_id: sim.TeammateBinding(WS_ID, QA_CH, orig.message_id, 501, QA_CH)},
            ),
            1,
        )
        dup = port.seed_message(QA_CH, USER_B, "같은 배지 문제 저도 겪어요")
        dup_posted = runner.poll_and_intake(
            dt(2026, 12, 16, 11, 0),
            bindings={
                dup.message_id: sim.TeammateBinding(
                    WS_ID, QA_CH, dup.message_id, duplicate_of_root_id=orig.message_id
                )
            },
        )
        self.assertEqual(dup_posted, 0)
        self.assertEqual(len(port.agent_replies_for_root(QA_CH, dup.message_id)), 0)
        self.assertEqual(len(port.agent_replies_for_root(QA_CH, orig.message_id)), 1)

    def test_05_fail_closed_wrong_channel_revoked_deleted_broken_link(self) -> None:
        # 5a. Work item from another channel is rejected.
        port, runner = self._make_env(approved_channels={QA_CH, OTHER_CH})
        root = port.seed_message(QA_CH, USER_A, "잘못된 채널 업무 매칭")
        ok, err = runner.bind_teammate_match(
            sim.TeammateBinding(WS_ID, QA_CH, root.message_id, 777, OTHER_CH)
        )
        self.assertFalse(ok)
        self.assertEqual(err, "work_item_channel_mismatch")

        # 5b. Wrong workspace is rejected.
        ok_ws, err_ws = runner.bind_teammate_match(
            sim.TeammateBinding(OTHER_WS_ID, QA_CH, root.message_id, 777, QA_CH)
        )
        self.assertFalse(ok_ws)
        self.assertEqual(err_ws, "workspace_mismatch")

        # 5c. Message from another channel is ignored in inbox poll.
        other_msg = port.seed_message(OTHER_CH, USER_A, "다른 채널 글")
        self.assertEqual(runner.poll_and_intake(dt(2026, 12, 16, 10, 0)), 1)  # only `root`
        self.assertNotIn(other_msg.message_id, runner.threads)

        # 5d. Deleted root halts with 0 additional replies.
        ok_bind, _ = runner.bind_teammate_match(
            sim.TeammateBinding(WS_ID, QA_CH, root.message_id, 778, QA_CH)
        )
        self.assertTrue(ok_bind)
        port.delete_message(root.message_id)
        runner.submit_fact(
            sim.DailyFactInput(root.message_id, dt(2026, 12, 16, 15, 0), stage="in_progress")
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 16, 17, 0)), 0)
        self.assertEqual(runner.threads[root.message_id].status, "halted")
        self.assertEqual(runner.threads[root.message_id].halt_reason, "root_deleted")

        # 5e. Channel approval revoked / agent left channel -> 0 replies.
        port2, runner2 = self._make_env()
        r2 = port2.seed_message(QA_CH, USER_A, "권한 회수 대조")
        self.assertEqual(
            runner2.poll_and_intake(
                dt(2026, 12, 16, 10, 0),
                bindings={r2.message_id: sim.TeammateBinding(WS_ID, QA_CH, r2.message_id, 779, QA_CH)},
            ),
            1,
        )
        port2.revoke_channel(QA_CH)
        runner2.submit_fact(sim.DailyFactInput(r2.message_id, dt(2026, 12, 16, 15, 0), stage="in_progress"))
        self.assertEqual(runner2.run_daily_batch(dt(2026, 12, 16, 17, 0)), 0)
        self.assertEqual(runner2.threads[r2.message_id].status, "halted")

        # 5f. Agent left channel -> 0 replies.
        port3, runner3 = self._make_env()
        r3 = port3.seed_message(QA_CH, USER_A, "채널 이탈 대조")
        self.assertEqual(
            runner3.poll_and_intake(
                dt(2026, 12, 16, 10, 0),
                bindings={r3.message_id: sim.TeammateBinding(WS_ID, QA_CH, r3.message_id, 780, QA_CH)},
            ),
            1,
        )
        port3.remove_agent_from_channel(QA_CH)
        runner3.submit_fact(sim.DailyFactInput(r3.message_id, dt(2026, 12, 16, 15, 0), stage="in_progress"))
        self.assertEqual(runner3.run_daily_batch(dt(2026, 12, 16, 17, 0)), 0)
        self.assertEqual(runner3.threads[r3.message_id].status, "halted")

        # 5g. Connection revoked -> 0 replies.
        port4, runner4 = self._make_env()
        r4 = port4.seed_message(QA_CH, USER_A, "연결 회수 대조")
        self.assertEqual(
            runner4.poll_and_intake(
                dt(2026, 12, 16, 10, 0),
                bindings={r4.message_id: sim.TeammateBinding(WS_ID, QA_CH, r4.message_id, 781, QA_CH)},
            ),
            1,
        )
        port4.revoke_connection()
        runner4.submit_fact(sim.DailyFactInput(r4.message_id, dt(2026, 12, 16, 15, 0), stage="in_progress"))
        self.assertEqual(runner4.run_daily_batch(dt(2026, 12, 16, 17, 0)), 0)
        self.assertEqual(runner4.threads[r4.message_id].status, "halted")

    def test_06_cursor_preserved_and_rejected_cursor_halts(self) -> None:
        port, runner = self._make_env()
        m1 = port.seed_message(QA_CH, USER_A, "첫 제보")
        self.assertEqual(runner.poll_and_intake(dt(2026, 12, 16, 10, 0)), 1)
        cursor_after_1 = runner.inbox_cursor
        self.assertEqual(cursor_after_1, "cur:1")

        # Empty poll preserves usable cursor and emits 0 replies.
        self.assertEqual(runner.poll_and_intake(dt(2026, 12, 16, 10, 5)), 0)
        self.assertEqual(runner.inbox_cursor, "cur:1")

        # Next event advances cursor without reprocessing m1.
        m2 = port.seed_message(QA_CH, USER_B, "둘째 제보")
        self.assertEqual(runner.poll_and_intake(dt(2026, 12, 16, 10, 10)), 1)
        self.assertEqual(runner.inbox_cursor, "cur:2")
        self.assertEqual(len(port.agent_replies_for_root(QA_CH, m1.message_id)), 1)
        self.assertEqual(len(port.agent_replies_for_root(QA_CH, m2.message_id)), 1)

        # Corrupted/rejected cursor halts fail-closed instead of resetting to 0.
        runner.inbox_cursor = "cur:9999"
        port.seed_message(QA_CH, USER_A, "셋째 제보")
        self.assertEqual(runner.poll_and_intake(dt(2026, 12, 16, 10, 15)), 0)
        self.assertTrue(runner.halted_globally)
        self.assertEqual(runner.global_halt_reason, "cursor_rejected")

    def test_07_design_stage_bundle_cap_3_and_total_cap_7(self) -> None:
        port, runner = self._make_env()
        design_ref = port.seed_message(QA_CH, USER_B, "예상 시안 공유 글")
        root = port.seed_message(QA_CH, USER_A, "상단 바 정렬 깨짐")
        self.assertEqual(
            runner.poll_and_intake(
                dt(2026, 12, 14, 10, 0),  # Monday
                bindings={
                    design_ref.message_id: sim.TeammateBinding(WS_ID, QA_CH, design_ref.message_id),
                    root.message_id: sim.TeammateBinding(WS_ID, QA_CH, root.message_id, 601, QA_CH),
                },
            ),
            2,  # intake on both roots; we track `root` below
        )
        # Day 1 (Mon): planned + shareable design v1 + same-channel ref -> reply #2 (stage_design #1)
        runner.submit_fact(
            sim.DailyFactInput(
                root.message_id,
                dt(2026, 12, 14, 15, 0),
                stage="planned",
                design=sim.DesignUpdate(
                    revision="v1",
                    summary="상단 바 높이를 고정해요",
                    shareable=True,
                    same_channel_ref_message_id=design_ref.message_id,
                ),
            )
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 14, 17, 0)), 1)
        r_mon = port.agent_replies_for_root(QA_CH, root.message_id)[-1]
        self.assertIn("예정", r_mon.body)
        self.assertIn("{{ref:1}}", r_mon.body)
        self.assertEqual(r_mon.refs, [{"kind": "message", "id": design_ref.message_id}])

        # Day 2 (Tue): in_progress, no design -> omits design line -> reply #3 (stage_design #2)
        runner.submit_fact(
            sim.DailyFactInput(root.message_id, dt(2026, 12, 15, 15, 0), stage="in_progress")
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 15, 17, 0)), 1)
        r_tue = port.agent_replies_for_root(QA_CH, root.message_id)[-1]
        self.assertIn("진행 중", r_tue.body)
        self.assertNotIn("예상 시안", r_tue.body)

        # Day 3 (Wed): done -> distinguishes done vs deployed -> reply #4 (stage_design #3)
        runner.submit_fact(
            sim.DailyFactInput(root.message_id, dt(2026, 12, 16, 15, 0), stage="done")
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 16, 17, 0)), 1)
        r_wed = port.agent_replies_for_root(QA_CH, root.message_id)[-1]
        self.assertIn("완료", r_wed.body)
        self.assertIn("반영 전", r_wed.body)

        # Day 4 (Thu): 4th stage/design update (design v2) blocked by cap 3 -> 0 replies!
        runner.submit_fact(
            sim.DailyFactInput(
                root.message_id,
                dt(2026, 12, 17, 15, 0),
                design=sim.DesignUpdate(revision="v2", summary="추가 수정안", shareable=True),
            )
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 17, 17, 0)), 0)

        # Day 4 (Thu): desktop release -> reply #5
        runner.submit_fact(
            sim.DailyFactInput(
                root.message_id,
                dt(2026, 12, 17, 16, 0),
                releases=[
                    sim.ReleaseEvidence("desktop", dt(2026, 12, 17, 16, 0), True, "team", "0.1.99", "next-99")
                ],
            )
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 17, 17, 0)), 1)

        # Day 5 (Fri): phone release -> reply #6
        runner.submit_fact(
            sim.DailyFactInput(
                root.message_id,
                dt(2026, 12, 18, 16, 0),
                releases=[
                    sim.ReleaseEvidence("phone", dt(2026, 12, 18, 16, 0), True, "team", "3999", "tf-3999")
                ],
            )
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 18, 17, 0)), 1)

        # Day 6 (Mon): web release -> reply #7 (total max = 7)
        runner.submit_fact(
            sim.DailyFactInput(
                root.message_id,
                dt(2026, 12, 21, 16, 0),
                releases=[
                    sim.ReleaseEvidence("web", dt(2026, 12, 21, 16, 0), True, "team", "v0.1.99", "web-99")
                ],
            )
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 21, 17, 0)), 1)
        self.assertEqual(runner.threads[root.message_id].total_reply_count, 7)
        self.assertEqual(len(port.agent_replies_for_root(QA_CH, root.message_id)), 7)

        # Day 7 (Tue): any 8th reply attempt is blocked -> 0
        runner.submit_fact(
            sim.DailyFactInput(
                root.message_id,
                dt(2026, 12, 22, 16, 0),
                releases=[
                    sim.ReleaseEvidence("desktop", dt(2026, 12, 22, 16, 0), True, "team", "0.1.100", "next-100")
                ],
            )
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 22, 17, 0)), 0)

    def test_08_cancel_blocks_subsequent_release_and_stage(self) -> None:
        port, runner = self._make_env()
        root = port.seed_message(QA_CH, USER_A, "취소될 제안")
        runner.poll_and_intake(
            dt(2026, 12, 16, 10, 0),
            bindings={root.message_id: sim.TeammateBinding(WS_ID, QA_CH, root.message_id, 602, QA_CH)},
        )
        runner.submit_fact(sim.DailyFactInput(root.message_id, dt(2026, 12, 16, 15, 0), stage="cancelled"))
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 16, 17, 0)), 1)
        self.assertEqual(runner.threads[root.message_id].status, "closed_cancelled")

        # Release after cancel -> 0 replies.
        runner.submit_fact(
            sim.DailyFactInput(
                root.message_id,
                dt(2026, 12, 17, 15, 0),
                releases=[
                    sim.ReleaseEvidence("web", dt(2026, 12, 17, 15, 0), True, "team", "v0.1.99", "web-99")
                ],
            )
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 17, 17, 0)), 0)

    def test_09_same_day_done_and_release_overlap_sends_release_only(self) -> None:
        port, runner = self._make_env()
        root = port.seed_message(QA_CH, USER_A, "같은 날 완료와 웹 배포")
        runner.poll_and_intake(
            dt(2026, 12, 16, 10, 0),
            bindings={root.message_id: sim.TeammateBinding(WS_ID, QA_CH, root.message_id, 603, QA_CH)},
        )
        runner.submit_fact(
            sim.DailyFactInput(
                root.message_id,
                dt(2026, 12, 16, 15, 0),
                stage="done",
                releases=[
                    sim.ReleaseEvidence("web", dt(2026, 12, 16, 16, 0), True, "team", "v0.1.99", "web-99")
                ],
            )
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 16, 17, 0)), 1)
        replies = port.agent_replies_for_root(QA_CH, root.message_id)
        self.assertEqual(len(replies), 2)  # intake + web release only
        self.assertIn("웹(v0.1.99)에 반영되었어요", replies[-1].body)
        self.assertNotIn("반영 전이에요", replies[-1].body)
        # Stage/design budget was NOT consumed, and next day does not send a stale "done" reply.
        self.assertEqual(runner.threads[root.message_id].stage_design_reply_count, 0)
        self.assertEqual(runner.threads[root.message_id].last_notified_stage, "done")
        runner.submit_fact(sim.DailyFactInput(root.message_id, dt(2026, 12, 17, 15, 0), stage="done"))
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 17, 17, 0)), 0)

    def test_10_release_requires_all_four_proofs_and_rejects_owner_or_staging(self) -> None:
        port, runner = self._make_env()
        root = port.seed_message(QA_CH, USER_A, "배포 4근거 음성 대조")
        runner.poll_and_intake(
            dt(2026, 12, 16, 10, 0),
            bindings={root.message_id: sim.TeammateBinding(WS_ID, QA_CH, root.message_id, 604, QA_CH)},
        )
        bad_cases = [
            sim.ReleaseEvidence("desktop", dt(2026, 12, 16, 15, 0), False, "team", "0.1.99", "next-99"),
            sim.ReleaseEvidence("desktop", dt(2026, 12, 16, 15, 0), True, "owner_only", "0.1.99", "owner-dmg"),
            sim.ReleaseEvidence("desktop", dt(2026, 12, 16, 15, 0), True, "staging", "0.1.99-staging.1", "staging-feed"),
            sim.ReleaseEvidence("desktop", dt(2026, 12, 16, 15, 0), True, "team", "", "next-99"),
            sim.ReleaseEvidence("desktop", dt(2026, 12, 16, 15, 0), True, "team", "0.1.99", ""),
        ]
        runner.submit_fact(
            sim.DailyFactInput(root.message_id, dt(2026, 12, 16, 15, 0), releases=bad_cases)
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 16, 17, 0)), 0)
        self.assertEqual(len(port.agent_replies_for_root(QA_CH, root.message_id)), 1)  # intake only

    def test_11_desktop_day1_phone_day2_and_same_day_non_intake_limit(self) -> None:
        port, runner = self._make_env()
        root = port.seed_message(QA_CH, USER_A, "데스크탑 먼저 폰 다음 날")
        runner.poll_and_intake(
            dt(2026, 12, 16, 10, 0),
            bindings={root.message_id: sim.TeammateBinding(WS_ID, QA_CH, root.message_id, 605, QA_CH)},
        )
        runner.submit_fact(
            sim.DailyFactInput(
                root.message_id,
                dt(2026, 12, 16, 16, 0),
                releases=[
                    sim.ReleaseEvidence("desktop", dt(2026, 12, 16, 16, 0), True, "team", "0.1.99", "next-99")
                ],
            )
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 16, 17, 0)), 1)

        # Second non-intake attempt on same day -> 0 replies.
        runner.submit_fact(
            sim.DailyFactInput(
                root.message_id,
                dt(2026, 12, 16, 17, 0),
                releases=[
                    sim.ReleaseEvidence("web", dt(2026, 12, 16, 17, 0), True, "team", "v0.1.99", "web-99")
                ],
            )
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 16, 17, 5)), 0)

        # Next day: phone ships -> 1 reply.
        runner.submit_fact(
            sim.DailyFactInput(
                root.message_id,
                dt(2026, 12, 17, 16, 0),
                releases=[
                    sim.ReleaseEvidence("phone", dt(2026, 12, 17, 16, 0), True, "team", "3999", "tf-3999")
                ],
            )
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 17, 17, 0)), 1)

        # Day 3: repeating desktop/phone produces 0 replies.
        runner.submit_fact(
            sim.DailyFactInput(
                root.message_id,
                dt(2026, 12, 18, 16, 0),
                releases=[
                    sim.ReleaseEvidence("desktop", dt(2026, 12, 18, 16, 0), True, "team", "0.1.100", "next-100"),
                    sim.ReleaseEvidence("phone", dt(2026, 12, 18, 16, 0), True, "team", "4000", "tf-4000"),
                ],
            )
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 18, 17, 0)), 0)

    def test_12_late_and_weekend_confirmations_defer_to_next_weekday(self) -> None:
        port, runner = self._make_env()
        root = port.seed_message(QA_CH, USER_A, "늦은 확인 이월 대조")
        runner.poll_and_intake(
            dt(2026, 12, 18, 10, 0),  # Friday
            bindings={root.message_id: sim.TeammateBinding(WS_ID, QA_CH, root.message_id, 606, QA_CH)},
        )
        # Confirmed at Friday 17:01 -> deferred past Friday 17:00, Saturday, Sunday.
        runner.submit_fact(
            sim.DailyFactInput(root.message_id, dt(2026, 12, 18, 17, 1), stage="in_progress")
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 18, 17, 0)), 0)
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 19, 17, 0)), 0)
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 20, 17, 0)), 0)
        # Monday before 17:00 -> 0; Monday 17:00 -> 1.
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 21, 16, 59)), 0)
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 21, 17, 0)), 1)

    def test_13_content_safety_guard_blocks_all_seven_forbidden_classes(self) -> None:
        forbidden_payloads = [
            ("person_name", "담당자 샘플이름님이 확인 중이에요", ["샘플이름"], None),
            ("dm_quote", "DM 원문: 비공개 메시지 내용", [], None),
            ("capture_marker", "수정 화면 [캡처]를 확인하세요", [], None),
            ("capture_attachment", "연결된 업무 #607 단계: 진행 중", [], ["00000000-0000-4000-8000-00000000aaaa"]),
            ("private_title", "비공개 채널 [경영전략비공개] 업무가 진행 중이에요", ["경영전략비공개"], None),
            ("external_link", "시안은 https://example.com/design 에서 확인해요", [], None),
            ("mention_user", "@teammate 확인 부탁해요", [], None),
            ("mention_channel", "@channel 반영되었어요", [], None),
            ("eta_promise", "연결된 업무 #607 내일 배포 예정이에요", [], None),
        ]
        for label, body, terms, atts in forbidden_payloads:
            with self.subTest(case=label):
                port, runner = self._make_env()
                root = port.seed_message(QA_CH, USER_A, f"금지 문구 시험 {label}")
                runner.poll_and_intake(
                    dt(2026, 12, 16, 10, 0),
                    bindings={root.message_id: sim.TeammateBinding(WS_ID, QA_CH, root.message_id, 607, QA_CH)},
                )
                runner.submit_fact(
                    sim.DailyFactInput(
                        root.message_id,
                        dt(2026, 12, 16, 15, 0),
                        stage="in_progress",
                        approved_by_teammate=True,
                        override_body=body,
                        override_attachment_ids=atts,
                        forbidden_terms=terms,
                    )
                )
                self.assertEqual(runner.run_daily_batch(dt(2026, 12, 16, 17, 0)), 0)
                self.assertEqual(len(port.agent_replies_for_root(QA_CH, root.message_id)), 1)

        # Unapproved draft -> 0 replies.
        port, runner = self._make_env()
        root = port.seed_message(QA_CH, USER_A, "미승인 문구 차단")
        runner.poll_and_intake(
            dt(2026, 12, 16, 10, 0),
            bindings={root.message_id: sim.TeammateBinding(WS_ID, QA_CH, root.message_id, 608, QA_CH)},
        )
        runner.submit_fact(
            sim.DailyFactInput(
                root.message_id,
                dt(2026, 12, 16, 15, 0),
                stage="in_progress",
                approved_by_teammate=False,
            )
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 16, 17, 0)), 0)

        # Wrong rootId override -> 0 replies.
        runner.submit_fact(
            sim.DailyFactInput(
                root.message_id,
                dt(2026, 12, 16, 15, 5),
                stage="in_progress",
                approved_by_teammate=True,
                override_root_id="00000000-0000-4000-8000-00000000ffff",
            )
        )
        self.assertEqual(runner.run_daily_batch(dt(2026, 12, 16, 17, 0)), 0)

    def test_14_pre_send_key_and_response_loss_reconciliation_and_hold(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            ledger_file = Path(tmpdir) / "qa-ops-ledger.json"

            # 14a. Response dropped AFTER server commit -> reconciles without duplicate post.
            port, runner = self._make_env(ledger_path=ledger_file)
            root = port.seed_message(QA_CH, USER_A, "커밋 후 응답 유실")
            port.fail_next_post_mode = "drop_after_commit"
            self.assertEqual(runner.poll_and_intake(dt(2026, 12, 16, 10, 0)), 1)
            self.assertEqual(port.post_call_count, 1)  # reconciled via read, no second post
            self.assertEqual(len(port.agent_replies_for_root(QA_CH, root.message_id)), 1)
            entry = runner.threads[root.message_id].reply_log[0]
            self.assertEqual(entry.status, "sent")
            self.assertIsNotNone(entry.message_id)
            mode = stat.S_IMODE(os.stat(ledger_file).st_mode)
            self.assertEqual(mode, 0o600)
            saved = json.loads(ledger_file.read_text(encoding="utf-8"))
            self.assertIn(root.message_id, saved["threads"])

            # 14b. Response dropped BEFORE server commit -> retries with exact same clientMsgId.
            port2, runner2 = self._make_env()
            root2 = port2.seed_message(QA_CH, USER_A, "커밋 전 응답 유실")
            port2.fail_next_post_mode = "drop_before_commit"
            self.assertEqual(runner2.poll_and_intake(dt(2026, 12, 16, 10, 0)), 1)
            self.assertEqual(port2.post_call_count, 2)
            replies2 = port2.agent_replies_for_root(QA_CH, root2.message_id)
            self.assertEqual(len(replies2), 1)
            self.assertEqual(
                replies2[0].client_msg_id,
                runner2.threads[root2.message_id].reply_log[0].client_msg_id,
            )

            # 14c. Unverifiable after response loss (conversation read fails) -> hold, 0 retry!
            port3, runner3 = self._make_env()
            root3 = port3.seed_message(QA_CH, USER_A, "대조 불가 보류")
            runner3.poll_and_intake(
                dt(2026, 12, 16, 10, 0),
                bindings={root3.message_id: sim.TeammateBinding(WS_ID, QA_CH, root3.message_id, 609, QA_CH)},
            )
            port3.fail_next_post_mode = "drop_after_commit"
            port3.fail_conversation_read = True
            runner3.submit_fact(
                sim.DailyFactInput(root3.message_id, dt(2026, 12, 16, 15, 0), stage="in_progress")
            )
            # First live check fails conversation read -> halts cleanly with 0 post.
            self.assertEqual(runner3.run_daily_batch(dt(2026, 12, 16, 17, 0)), 0)
            self.assertEqual(runner3.threads[root3.message_id].status, "halted")

            # Also test direct post-loss reconciliation hold when read fails after send:
            port4, runner4 = self._make_env()
            root4 = port4.seed_message(QA_CH, USER_A, "전송 후 대조 불가 보류")
            runner4.poll_and_intake(
                dt(2026, 12, 16, 10, 0),
                bindings={root4.message_id: sim.TeammateBinding(WS_ID, QA_CH, root4.message_id, 610, QA_CH)},
            )
            orig_conv_read = port4.oort_conversation_read
            calls = {"n": 0}

            def fail_second_read(*, channel_id: str, limit: int = 200) -> dict:
                calls["n"] += 1
                if calls["n"] >= 2:
                    raise sim.PortUnavailableError("read_failed_during_reconcile")
                return orig_conv_read(channel_id=channel_id, limit=limit)

            port4.oort_conversation_read = fail_second_read  # type: ignore[method-assign]
            port4.fail_next_post_mode = "drop_after_commit"
            runner4.submit_fact(
                sim.DailyFactInput(root4.message_id, dt(2026, 12, 16, 15, 0), stage="in_progress")
            )
            self.assertEqual(runner4.run_daily_batch(dt(2026, 12, 16, 17, 0)), 0)
            rec4 = runner4.threads[root4.message_id]
            self.assertEqual(rec4.status, "hold_reconcile")
            self.assertEqual(rec4.reply_log[-1].status, "hold_reconcile")
            # Subsequent batch while held emits 0 replies.
            runner4.submit_fact(
                sim.DailyFactInput(root4.message_id, dt(2026, 12, 17, 15, 0), stage="done")
            )
            self.assertEqual(runner4.run_daily_batch(dt(2026, 12, 17, 17, 0)), 0)

    def test_15_scenario_matrix_all_pass(self) -> None:
        rows = sim.run_scenario_matrix()
        self.assertGreaterEqual(len(rows), 12)
        for row in rows:
            with self.subTest(scenario=row["scenario"]):
                self.assertTrue(row["pass"], f"Scenario failed: {row}")

    def test_16_runbook_contract_checks(self) -> None:
        runbook = REPO_ROOT / "docs/runbooks/qa-thread-progress-updates.md"
        self.assertTrue(runbook.is_file(), f"Missing runbook: {runbook}")
        text = runbook.read_text(encoding="utf-8")

        required_markers = [
            "#4290",
            "#4793",
            "ADR-0222",
            "ADR-0171",
            "#4616",
            "#4706",
            "oort_inbox_read",
            "oort_conversation_read",
            "oort_message_post",
            "channelId",
            "rootId",
            "clientMsgId",
            "17시",
            "runtime-unverified",
            "개인 알림을 보장하지 않",
            "B1",
            "B2",
            "B3",
        ]
        for marker in required_markers:
            with self.subTest(marker=marker):
                self.assertIn(marker, text)

        # Verify no synthetic message bubble block leaks external URLs or @mentions.
        bubble_blocks = re.findall(r"```text\n(.*?)\n```", text, flags=re.DOTALL)
        self.assertGreaterEqual(len(bubble_blocks), 5)
        for idx, block in enumerate(bubble_blocks):
            with self.subTest(bubble=idx):
                violations = sim.validate_channel_visible_body(
                    block,
                    refs=[{"kind": "message", "id": "00000000-0000-4000-8000-000000008000"}]
                    if "{{ref:1}}" in block
                    else None,
                )
                self.assertEqual(violations, [], f"Unsafe runbook bubble #{idx}: {violations}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
