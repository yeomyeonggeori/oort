#!/usr/bin/env python3
"""Isolated mock-conversation simulator for #7510 QA thread progress updates.

Pure Python standard library, zero network, zero Docker, zero real workspace IDs.
Models the Agent Port tool boundary (`oort_inbox_read`, `oort_conversation_read`,
`oort_message_post`) and the private ops ledger so every acceptance rule of #7510
can be verified deterministically before any live #4616/#4706 connection.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import uuid
from dataclasses import dataclass, field
from datetime import datetime, time, timedelta
from pathlib import Path
from typing import Any, Callable
from zoneinfo import ZoneInfo

# Synthetic RFC 4122 namespace UUID for deterministic mock clientMsgId generation.
_CLIENT_MSG_NAMESPACE = uuid.UUID("00000000-0000-4000-8000-000000007510")

VALID_STAGES = ("planned", "in_progress", "done", "cancelled")
STAGE_LABELS_KO = {
    "planned": "예정",
    "in_progress": "진행 중",
    "done": "완료",
    "cancelled": "취소",
}
VALID_SURFACES = ("web", "desktop", "phone")
SURFACE_LABELS_KO = {
    "web": "웹",
    "desktop": "데스크탑",
    "phone": "폰",
}

MAX_STAGE_DESIGN_REPLIES = 3
MAX_TOTAL_REPLIES = 7
BATCH_HOUR = 17
BATCH_MINUTE = 0

# Patterns forbidden in channel-visible QA thread replies (Acceptance 5).
EXTERNAL_URL_RE = re.compile(
    r"(?:https?://|www\.|(?:github\.com|figma\.com|linear\.app|notion\.so|slack\.com)/)",
    re.IGNORECASE,
)
MENTION_RE = re.compile(
    r"(?:^|[\s(\[「『\"'])@(?:channel|here|everyone|all|모두|전체|[A-Za-z0-9_.-]+|[가-힣]{1,20})",
    re.IGNORECASE,
)
ETA_PROMISE_RE = re.compile(
    r"(?:"
    r"예정일|배포\s*예정|반영\s*예정|출시\s*예정|"
    r"(?:오늘|내일|모레|이번\s*주|다음\s*주|금주|차주|[월화수목금토일]요일)\s*(?:중|까지|안으로)?\s*(?:배포|반영|출시|완료)|"
    r"\d{1,2}\s*[월/.-]\s*\d{1,2}\s*일?\s*(?:까지|에)?\s*(?:배포|반영|출시|예정)|"
    r"\bETA\b"
    r")",
    re.IGNORECASE,
)
CAPTURE_MARKER_RE = re.compile(
    r"(?:\[캡처\]|\[스크린샷\]|스크린샷\s*첨부|캡처\s*첨부|DM\s*원문\s*:)",
    re.IGNORECASE,
)
REF_MARKER_RE = re.compile(r"\{\{ref:(\d+)\}\}")


class AgentPortError(Exception):
    """Base error raised by the mock Agent Port boundary."""


class PortUnavailableError(AgentPortError):
    """Raised when connection/channel/cursor/permissions fail closed."""


class ResponseLostError(AgentPortError):
    """Raised when a post request's response is dropped after send."""


def _is_valid_uuid(value: str | None) -> bool:
    if not value or not isinstance(value, str):
        return False
    try:
        uuid.UUID(value)
        return True
    except ValueError:
        return False


def _body_sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def make_client_msg_id(
    workspace_id: str,
    channel_id: str,
    root_message_id: str,
    reply_date: str,
    bundle_kind: str,
) -> str:
    """Deterministic UUIDv5 key for one reply bundle so retries reuse the same key."""
    key = f"{workspace_id}:{channel_id}:{root_message_id}:{reply_date}:{bundle_kind}"
    return str(uuid.uuid5(_CLIENT_MSG_NAMESPACE, key))


@dataclass
class MockMessage:
    message_id: str
    channel_id: str
    seq: int
    author_id: str
    author_kind: str  # "human" | "agent" | "service"
    body: str
    root_id: str | None = None
    client_msg_id: str | None = None
    deleted: bool = False
    is_build_announcement: bool = False
    refs: list[dict[str, str]] = field(default_factory=list)


@dataclass
class InboxEvent:
    inbox_seq: int
    kind: str  # "message" | "agent_job" | "agent_run"
    channel_id: str
    message_id: str
    message_seq: int
    author_kind: str


class MockAgentPort:
    """Isolated in-memory stand-in for oort Agent Port MCP tools.

    Only models the three existing tools used by #7510:
      - oort_inbox_read (agent:inbox:read)
      - oort_conversation_read (messages:read)
      - oort_message_post (messages:write)
    No work_item read tool exists here, mirroring server-rust/crates/momo-mcp.
    """

    def __init__(
        self,
        workspace_id: str,
        agent_member_id: str,
        approved_channel_ids: set[str],
        member_channel_ids: set[str] | None = None,
        scopes: set[str] | None = None,
    ) -> None:
        self.workspace_id = workspace_id
        self.agent_member_id = agent_member_id
        self.approved_channel_ids = set(approved_channel_ids)
        self.member_channel_ids = (
            set(member_channel_ids)
            if member_channel_ids is not None
            else set(approved_channel_ids)
        )
        self.scopes = (
            set(scopes)
            if scopes is not None
            else {
                "agent:port:connect",
                "agent:inbox:read",
                "messages:read",
                "messages:write",
            }
        )
        self.connection_active = True
        self.channel_archived: set[str] = set()
        self._messages_by_channel: dict[str, list[MockMessage]] = {}
        self._messages_by_id: dict[str, MockMessage] = {}
        self._seq_by_channel: dict[str, int] = {}
        self._idempotency: dict[tuple[str, str], MockMessage] = {}
        self._inbox_events: list[InboxEvent] = []
        self._next_inbox_seq = 1
        self._valid_cursors: set[str] = {"cur:0"}
        self.fail_next_post_mode: str | None = None  # "drop_after_commit" | "drop_before_commit"
        self.fail_conversation_read = False
        self.post_call_count = 0

    def _require_connection(self, scope: str) -> None:
        if not self.connection_active:
            raise PortUnavailableError("connection_inactive")
        if "agent:port:connect" not in self.scopes or scope not in self.scopes:
            raise PortUnavailableError(f"missing_scope:{scope}")

    def _require_channel_access(self, channel_id: str) -> None:
        if (
            channel_id not in self.approved_channel_ids
            or channel_id not in self.member_channel_ids
            or channel_id in self.channel_archived
        ):
            raise PortUnavailableError("channel_unavailable")

    def seed_message(
        self,
        channel_id: str,
        author_id: str,
        body: str,
        *,
        author_kind: str = "human",
        root_id: str | None = None,
        message_id: str | None = None,
        is_build_announcement: bool = False,
        enqueue_inbox: bool = True,
    ) -> MockMessage:
        msg_id = message_id or str(uuid.uuid4())
        seq = self._seq_by_channel.get(channel_id, 0) + 1
        self._seq_by_channel[channel_id] = seq
        msg = MockMessage(
            message_id=msg_id,
            channel_id=channel_id,
            seq=seq,
            author_id=author_id,
            author_kind=author_kind,
            body=body,
            root_id=root_id,
            is_build_announcement=is_build_announcement,
        )
        self._messages_by_channel.setdefault(channel_id, []).append(msg)
        self._messages_by_id[msg_id] = msg
        if enqueue_inbox and channel_id in self.approved_channel_ids:
            ev = InboxEvent(
                inbox_seq=self._next_inbox_seq,
                kind="message",
                channel_id=channel_id,
                message_id=msg_id,
                message_seq=seq,
                author_kind=author_kind,
            )
            self._next_inbox_seq += 1
            self._inbox_events.append(ev)
        return msg

    def delete_message(self, message_id: str) -> None:
        if message_id in self._messages_by_id:
            self._messages_by_id[message_id].deleted = True

    def revoke_channel(self, channel_id: str) -> None:
        self.approved_channel_ids.discard(channel_id)

    def remove_agent_from_channel(self, channel_id: str) -> None:
        self.member_channel_ids.discard(channel_id)

    def revoke_connection(self) -> None:
        self.connection_active = False

    def oort_inbox_read(
        self,
        *,
        cursor: str | None = None,
        limit: int = 50,
    ) -> dict[str, Any]:
        self._require_connection("agent:inbox:read")
        if limit < 1 or limit > 100:
            raise ValueError("invalid_limit")
        after_seq = 0
        if cursor is not None:
            if cursor not in self._valid_cursors or not cursor.startswith("cur:"):
                raise PortUnavailableError("cursor_rejected")
            after_seq = int(cursor.split(":", 1)[1])

        visible = [
            ev
            for ev in self._inbox_events
            if ev.inbox_seq > after_seq
            and ev.channel_id in self.approved_channel_ids
            and ev.channel_id in self.member_channel_ids
        ]
        page = visible[:limit]
        has_more = len(visible) > limit
        next_seq = page[-1].inbox_seq if page else after_seq
        next_cursor = f"cur:{next_seq}"
        self._valid_cursors.add(next_cursor)

        return {
            "events": [
                {
                    "kind": ev.kind,
                    "channelId": ev.channel_id,
                    "messageId": ev.message_id,
                    "messageSeq": ev.message_seq,
                    "origin": {
                        "authorKind": ev.author_kind,
                        "external": False,
                    },
                }
                for ev in page
            ],
            "nextCursor": next_cursor,
            "hasMore": has_more,
        }

    def oort_conversation_read(
        self,
        *,
        channel_id: str,
        limit: int = 200,
    ) -> dict[str, Any]:
        self._require_connection("messages:read")
        if self.fail_conversation_read:
            raise PortUnavailableError("conversation_read_failed")
        self._require_channel_access(channel_id)
        msgs = self._messages_by_channel.get(channel_id, [])[-limit:]
        return {
            "channelId": channel_id,
            "messages": [
                {
                    "id": m.message_id,
                    "channelId": m.channel_id,
                    "seq": m.seq,
                    "authorId": m.author_id,
                    "authorKind": m.author_kind,
                    "rootId": m.root_id,
                    "deleted": m.deleted,
                    "body": "" if m.deleted else m.body,
                    "isBuildAnnouncement": m.is_build_announcement,
                    "refs": list(m.refs),
                }
                for m in msgs
            ],
        }

    def oort_message_post(
        self,
        *,
        channel_id: str,
        client_msg_id: str,
        body: str,
        root_id: str | None = None,
        refs: list[dict[str, str]] | None = None,
        attachment_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        self.post_call_count += 1
        self._require_connection("messages:write")
        self._require_channel_access(channel_id)
        if not _is_valid_uuid(channel_id) or not _is_valid_uuid(client_msg_id):
            raise ValueError("invalid_uuid")
        if not body or len(body) > 8000:
            raise ValueError("invalid_body")
        if attachment_ids:
            raise ValueError("attachments_forbidden_for_qa_updates")
        if root_id is not None:
            root = self._messages_by_id.get(root_id)
            if root is None or root.channel_id != channel_id or root.deleted:
                raise PortUnavailableError("root_unavailable")

        if refs:
            ordinals = list(range(1, len(refs) + 1))
            found = [int(m) for m in REF_MARKER_RE.findall(body)]
            if sorted(found) != ordinals or len(found) != len(ordinals):
                raise ValueError("ref_marker_mismatch")
            for ref in refs:
                if ref.get("kind") != "message":
                    raise ValueError("ref_kind_must_be_message")
                target = self._messages_by_id.get(ref.get("id", ""))
                if target is None or target.channel_id != channel_id or target.deleted:
                    raise PortUnavailableError("ref_target_unavailable")

        mode = self.fail_next_post_mode
        if mode == "drop_before_commit":
            self.fail_next_post_mode = None
            raise ResponseLostError("transport_dropped_before_commit")

        dedupe_key = (channel_id, client_msg_id)
        existing = self._idempotency.get(dedupe_key)
        if existing is not None:
            return {
                "messageId": existing.message_id,
                "seq": existing.seq,
                "deduplicated": True,
            }

        seq = self._seq_by_channel.get(channel_id, 0) + 1
        self._seq_by_channel[channel_id] = seq
        msg_id = str(uuid.uuid4())
        msg = MockMessage(
            message_id=msg_id,
            channel_id=channel_id,
            seq=seq,
            author_id=self.agent_member_id,
            author_kind="agent",
            body=body,
            root_id=root_id,
            client_msg_id=client_msg_id,
            refs=list(refs or []),
        )
        self._messages_by_channel.setdefault(channel_id, []).append(msg)
        self._messages_by_id[msg_id] = msg
        self._idempotency[dedupe_key] = msg

        if mode == "drop_after_commit":
            self.fail_next_post_mode = None
            raise ResponseLostError("transport_dropped_after_commit")

        return {
            "messageId": msg_id,
            "seq": seq,
            "deduplicated": False,
        }

    def agent_replies_for_root(self, channel_id: str, root_id: str) -> list[MockMessage]:
        return [
            m
            for m in self._messages_by_channel.get(channel_id, [])
            if m.author_id == self.agent_member_id and m.root_id == root_id and not m.deleted
        ]


@dataclass
class TeammateBinding:
    """Teammate-verified binding between a QA root message and a work item."""

    workspace_id: str
    channel_id: str
    root_message_id: str
    work_item_number: int | None = None
    work_item_channel_id: str | None = None
    duplicate_of_root_id: str | None = None


@dataclass
class DesignUpdate:
    """Teammate-verified shareable expected design info."""

    revision: str
    summary: str
    shareable: bool = True
    same_channel_ref_message_id: str | None = None


@dataclass
class ReleaseEvidence:
    """Teammate-verified release facts for one surface (web/desktop/phone)."""

    surface: str  # "web" | "desktop" | "phone"
    confirmed_at: datetime
    has_inclusion_proof: bool
    audience: str  # "team" | "owner_only" | "staging"
    version_or_build: str
    deploy_record_ref: str


@dataclass
class DailyFactInput:
    """Structured facts confirmed by a teammate for one QA thread."""

    root_message_id: str
    confirmed_at: datetime
    stage: str | None = None  # "planned" | "in_progress" | "done" | "cancelled"
    design: DesignUpdate | None = None
    releases: list[ReleaseEvidence] = field(default_factory=list)
    approved_by_teammate: bool = True
    override_body: str | None = None
    override_attachment_ids: list[str] | None = None
    override_root_id: str | None = None
    forbidden_terms: list[str] = field(default_factory=list)


@dataclass
class ReplyLogEntry:
    reply_date: str
    bundle_kind: str  # "intake" | "stage_design" | "release"
    client_msg_id: str
    status: str  # "pending" | "sent" | "hold_reconcile"
    approved_body_hash: str
    message_id: str | None = None
    message_seq: int | None = None
    surfaces: list[str] = field(default_factory=list)


@dataclass
class ThreadLedgerRecord:
    workspace_id: str
    channel_id: str
    root_message_id: str
    work_item_number: int | None = None
    work_item_channel_id: str | None = None
    intake_sent: bool = False
    last_notified_stage: str | None = None
    design_revision: str | None = None
    released_surfaces: dict[str, dict[str, str]] = field(default_factory=dict)
    stage_design_reply_count: int = 0
    total_reply_count: int = 0
    status: str = "active"  # "active" | "halted" | "closed_cancelled" | "hold_reconcile"
    halt_reason: str | None = None
    reply_log: list[ReplyLogEntry] = field(default_factory=list)
    pending_facts: list[DailyFactInput] = field(default_factory=list)

    def has_non_intake_reply_on(self, date_str: str) -> bool:
        return any(
            entry.reply_date == date_str
            and entry.bundle_kind != "intake"
            and entry.status in ("sent", "pending", "hold_reconcile")
            for entry in self.reply_log
        )

    def to_public_example_dict(self) -> dict[str, Any]:
        return {
            "bindingKey": {
                "workspaceId": self.workspace_id,
                "channelId": self.channel_id,
                "rootMessageId": self.root_message_id,
                "workItemNumber": self.work_item_number,
                "workItemChannelId": self.work_item_channel_id,
            },
            "status": self.status,
            "haltReason": self.halt_reason,
            "intakeSent": self.intake_sent,
            "lastNotifiedStage": self.last_notified_stage,
            "designRevision": self.design_revision,
            "releasedSurfaces": self.released_surfaces,
            "stageDesignReplyCount": self.stage_design_reply_count,
            "totalReplyCount": self.total_reply_count,
            "replyLog": [
                {
                    "date": e.reply_date,
                    "kind": e.bundle_kind,
                    "clientMsgId": e.client_msg_id,
                    "status": e.status,
                    "messageId": e.message_id,
                    "messageSeq": e.message_seq,
                    "approvedBodyHash": e.approved_body_hash,
                    "surfaces": e.surfaces,
                }
                for e in self.reply_log
            ],
        }


def validate_channel_visible_body(
    body: str,
    *,
    forbidden_terms: list[str] | None = None,
    attachment_ids: list[str] | None = None,
    refs: list[dict[str, str]] | None = None,
) -> list[str]:
    """Return list of safety violation codes. Empty list means safe to post."""
    violations: list[str] = []
    if not body or not body.strip():
        violations.append("empty_body")
    if attachment_ids:
        violations.append("capture_attachment_forbidden")
    if EXTERNAL_URL_RE.search(body):
        violations.append("external_link_forbidden")
    if MENTION_RE.search(body):
        violations.append("mention_forbidden")
    if ETA_PROMISE_RE.search(body):
        violations.append("eta_promise_forbidden")
    if CAPTURE_MARKER_RE.search(body):
        violations.append("capture_or_dm_quote_forbidden")
    for term in forbidden_terms or []:
        if term and term in body:
            violations.append(f"forbidden_private_term:{term}")
    found_refs = [int(m) for m in REF_MARKER_RE.findall(body)]
    if refs:
        expected = list(range(1, len(refs) + 1))
        if sorted(found_refs) != expected or len(found_refs) != len(expected):
            violations.append("ref_marker_mismatch")
    elif found_refs:
        violations.append("dangling_ref_marker")
    return violations


def is_build_wide_announcement(msg: dict[str, Any]) -> bool:
    """Detect #4793 build-wide update announcements excluded from new QA intake."""
    if msg.get("isBuildAnnouncement"):
        return True
    body = msg.get("body", "")
    return body.startswith("[업데이트 소식]") or body.startswith("업데이트 소식:")


class QaThreadUpdateRunner:
    """Implements the #7510 operating contract over MockAgentPort + private ledger."""

    def __init__(
        self,
        port: MockAgentPort,
        *,
        allowed_workspace_id: str,
        allowed_channel_id: str,
        workspace_tz: str = "Asia/Seoul",
        ledger_path: Path | None = None,
    ) -> None:
        self.port = port
        self.allowed_workspace_id = allowed_workspace_id
        self.allowed_channel_id = allowed_channel_id
        self.tz = ZoneInfo(workspace_tz)
        self.ledger_path = ledger_path
        self.inbox_cursor: str | None = None
        self.processed_message_ids: set[str] = set()
        self.duplicate_root_map: dict[str, str] = {}
        self.threads: dict[str, ThreadLedgerRecord] = {}
        self.halted_globally: bool = False
        self.global_halt_reason: str | None = None

    def persist_ledger(self) -> None:
        if self.ledger_path is None:
            return
        payload = {
            "workspaceId": self.allowed_workspace_id,
            "channelId": self.allowed_channel_id,
            "inboxCursor": self.inbox_cursor,
            "haltedGlobally": self.halted_globally,
            "globalHaltReason": self.global_halt_reason,
            "threads": {
                root_id: rec.to_public_example_dict()
                for root_id, rec in self.threads.items()
            },
        }
        tmp_path = self.ledger_path.with_suffix(".tmp")
        fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
        os.replace(tmp_path, self.ledger_path)

    def _check_channel_and_root_alive(
        self, root_message_id: str
    ) -> tuple[bool, dict[str, dict[str, Any]], str | None]:
        """Verify allowed channel access and that root message still exists."""
        if self.port.workspace_id != self.allowed_workspace_id:
            return False, {}, "workspace_mismatch"
        try:
            page = self.port.oort_conversation_read(channel_id=self.allowed_channel_id)
        except PortUnavailableError as exc:
            return False, {}, str(exc)
        by_id = {m["id"]: m for m in page["messages"]}
        root = by_id.get(root_message_id)
        if root is None:
            return False, by_id, "root_not_found"
        if root.get("deleted"):
            return False, by_id, "root_deleted"
        if root.get("rootId") is not None:
            return False, by_id, "not_a_root_message"
        return True, by_id, None

    def _validate_binding(self, binding: TeammateBinding) -> str | None:
        if binding.workspace_id != self.allowed_workspace_id:
            return "workspace_mismatch"
        if binding.channel_id != self.allowed_channel_id:
            return "channel_mismatch"
        if not _is_valid_uuid(binding.root_message_id):
            return "invalid_root_id"
        if binding.work_item_number is not None:
            if binding.work_item_number <= 0:
                return "invalid_work_item_number"
            if binding.work_item_channel_id != self.allowed_channel_id:
                return "work_item_channel_mismatch"
        return None

    def bind_teammate_match(self, binding: TeammateBinding) -> tuple[bool, str | None]:
        """Record teammate-verified binding or duplicate consolidation."""
        err = self._validate_binding(binding)
        if err is not None:
            if binding.root_message_id in self.threads:
                rec = self.threads[binding.root_message_id]
                rec.status = "halted"
                rec.halt_reason = err
            self.persist_ledger()
            return False, err

        if binding.duplicate_of_root_id is not None:
            if binding.duplicate_of_root_id not in self.threads:
                return False, "duplicate_target_missing"
            self.duplicate_root_map[binding.root_message_id] = binding.duplicate_of_root_id
            self.processed_message_ids.add(binding.root_message_id)
            self.persist_ledger()
            return True, "consolidated_duplicate"

        rec = self.threads.get(binding.root_message_id)
        if rec is None:
            rec = ThreadLedgerRecord(
                workspace_id=binding.workspace_id,
                channel_id=binding.channel_id,
                root_message_id=binding.root_message_id,
            )
            self.threads[binding.root_message_id] = rec
        rec.work_item_number = binding.work_item_number
        rec.work_item_channel_id = binding.work_item_channel_id
        self.persist_ledger()
        return True, None

    def poll_and_intake(
        self,
        now: datetime,
        *,
        bindings: dict[str, TeammateBinding] | None = None,
        approved_intake_body: Callable[[str], str] | None = None,
    ) -> int:
        """Poll oort_inbox_read preserving cursor and send immediate intake once per new QA."""
        if self.halted_globally:
            return 0
        bindings = bindings or {}
        posted = 0
        local_date = now.astimezone(self.tz).date().isoformat()

        while True:
            try:
                page = self.port.oort_inbox_read(cursor=self.inbox_cursor, limit=50)
            except PortUnavailableError as exc:
                # Never reset cursor on rejection; fail closed and halt.
                self.halted_globally = True
                self.global_halt_reason = str(exc)
                self.persist_ledger()
                return posted

            events = page["events"]
            self.inbox_cursor = page["nextCursor"]
            self.persist_ledger()

            if events:
                try:
                    conv = self.port.oort_conversation_read(channel_id=self.allowed_channel_id)
                except PortUnavailableError as exc:
                    self.halted_globally = True
                    self.global_halt_reason = str(exc)
                    self.persist_ledger()
                    return posted
                by_id = {m["id"]: m for m in conv["messages"]}

                for ev in events:
                    if ev["kind"] != "message":
                        continue
                    if ev["channelId"] != self.allowed_channel_id:
                        continue
                    msg_id = ev["messageId"]
                    if msg_id in self.processed_message_ids:
                        continue
                    msg = by_id.get(msg_id)
                    if msg is None or msg.get("deleted"):
                        self.processed_message_ids.add(msg_id)
                        continue
                    # Exclude own replies (ADR-0171 D7) and #4793 build announcements.
                    if msg["authorId"] == self.port.agent_member_id:
                        self.processed_message_ids.add(msg_id)
                        continue
                    if is_build_wide_announcement(msg):
                        self.processed_message_ids.add(msg_id)
                        continue
                    # Replies inside existing threads do not open new QA records.
                    if msg["rootId"] is not None:
                        self.processed_message_ids.add(msg_id)
                        continue

                    binding = bindings.get(msg_id)
                    if binding is not None:
                        ok, reason = self.bind_teammate_match(binding)
                        if not ok:
                            self.processed_message_ids.add(msg_id)
                            continue
                        if reason == "consolidated_duplicate":
                            # Duplicate issue consolidated to original thread -> 0 extra reply.
                            continue

                    if msg_id in self.duplicate_root_map:
                        self.processed_message_ids.add(msg_id)
                        continue

                    rec = self.threads.get(msg_id)
                    if rec is None:
                        rec = ThreadLedgerRecord(
                            workspace_id=self.allowed_workspace_id,
                            channel_id=self.allowed_channel_id,
                            root_message_id=msg_id,
                        )
                        self.threads[msg_id] = rec

                    if rec.intake_sent or rec.status != "active":
                        self.processed_message_ids.add(msg_id)
                        continue

                    # Check whether a pre-existing #4290/self intake reply is already in thread.
                    existing_agent_reply = any(
                        m["rootId"] == msg_id
                        and m["authorId"] == self.port.agent_member_id
                        and not m.get("deleted")
                        for m in conv["messages"]
                    )
                    if existing_agent_reply:
                        rec.intake_sent = True
                        self.processed_message_ids.add(msg_id)
                        self.persist_ledger()
                        continue

                    body = (
                        approved_intake_body(msg_id)
                        if approved_intake_body
                        else "제보를 확인했어요. 담당 팀원이 내용을 확인한 뒤 바뀐 소식을 이 스레드에 남겨 드릴게요."
                    )
                    sent = self._send_with_reconciliation(
                        rec=rec,
                        reply_date=local_date,
                        bundle_kind="intake",
                        body=body,
                        approved_by_teammate=True,
                    )
                    if sent:
                        rec.intake_sent = True
                        posted += 1
                    self.processed_message_ids.add(msg_id)
                    self.persist_ledger()

            if not page["hasMore"]:
                break

        return posted

    def submit_fact(self, fact: DailyFactInput) -> None:
        """Queue a teammate-verified fact for the next eligible weekday 17:00 batch."""
        root_id = self.duplicate_root_map.get(fact.root_message_id, fact.root_message_id)
        rec = self.threads.get(root_id)
        if rec is None:
            return
        rec.pending_facts.append(fact)

    def _is_eligible_batch_time(self, batch_at: datetime) -> bool:
        local = batch_at.astimezone(self.tz)
        if local.weekday() >= 5:
            return False
        return (local.hour, local.minute) >= (BATCH_HOUR, BATCH_MINUTE)

    def _cutoff_for_batch(self, batch_at: datetime) -> datetime:
        local = batch_at.astimezone(self.tz)
        return datetime.combine(
            local.date(),
            time(BATCH_HOUR, BATCH_MINUTE),
            tzinfo=self.tz,
        )

    def run_daily_batch(self, batch_at: datetime) -> int:
        """Run the weekday 17:00 workspace-time update batch across active QA threads."""
        if self.halted_globally:
            return 0
        if not self._is_eligible_batch_time(batch_at):
            return 0

        cutoff = self._cutoff_for_batch(batch_at)
        local_date = cutoff.date().isoformat()
        posted = 0

        for rec in self.threads.values():
            if not rec.pending_facts:
                continue

            eligible: list[DailyFactInput] = []
            deferred: list[DailyFactInput] = []
            for fact in rec.pending_facts:
                if fact.confirmed_at.astimezone(self.tz) <= cutoff:
                    eligible.append(fact)
                else:
                    deferred.append(fact)
            rec.pending_facts = deferred

            if not eligible:
                continue

            if rec.status in ("halted", "closed_cancelled", "hold_reconcile"):
                continue
            if rec.work_item_number is None or rec.work_item_channel_id != self.allowed_channel_id:
                # Acceptance 1: no work item -> intake only; wrong channel -> halt.
                if rec.work_item_number is not None and rec.work_item_channel_id != self.allowed_channel_id:
                    rec.status = "halted"
                    rec.halt_reason = "work_item_channel_mismatch"
                continue
            if rec.total_reply_count >= MAX_TOTAL_REPLIES:
                continue
            if rec.has_non_intake_reply_on(local_date):
                # Acceptance 4: at most 1 non-intake reply per day per thread.
                continue

            alive, by_id, reason = self._check_channel_and_root_alive(rec.root_message_id)
            if not alive:
                rec.status = "halted"
                rec.halt_reason = reason
                self.persist_ledger()
                continue

            # Consolidate eligible facts for this 17:00 window.
            latest_stage: str | None = None
            latest_design: DesignUpdate | None = None
            verified_releases: list[ReleaseEvidence] = []
            approved_all = True
            override_body: str | None = None
            override_attachments: list[str] | None = None
            override_root_id: str | None = None
            forbidden_terms: list[str] = []

            for fact in eligible:
                if not fact.approved_by_teammate:
                    approved_all = False
                if fact.override_body is not None:
                    override_body = fact.override_body
                if fact.override_attachment_ids is not None:
                    override_attachments = fact.override_attachment_ids
                if fact.override_root_id is not None:
                    override_root_id = fact.override_root_id
                forbidden_terms.extend(fact.forbidden_terms)

                if fact.stage is not None:
                    if fact.stage not in VALID_STAGES:
                        rec.status = "halted"
                        rec.halt_reason = "invalid_stage"
                        approved_all = False
                        break
                    latest_stage = fact.stage

                if fact.design is not None and fact.design.shareable:
                    latest_design = fact.design

                for rel in fact.releases:
                    if rel.confirmed_at.astimezone(self.tz) > cutoff:
                        # Late release confirmation rolls over to next weekday.
                        rec.pending_facts.append(
                            DailyFactInput(
                                root_message_id=rec.root_message_id,
                                confirmed_at=rel.confirmed_at,
                                releases=[rel],
                                approved_by_teammate=fact.approved_by_teammate,
                            )
                        )
                        continue
                    if self._is_release_verified(rec, rel):
                        verified_releases.append(rel)

            if rec.status != "active":
                self.persist_ledger()
                continue

            # Deduplicate surfaces within the same batch (preserve order).
            new_releases_by_surface: dict[str, ReleaseEvidence] = {}
            for rel in verified_releases:
                if rel.surface not in rec.released_surfaces and rel.surface not in new_releases_by_surface:
                    new_releases_by_surface[rel.surface] = rel

            # Cancel closes thread; no release notice after cancel.
            if latest_stage == "cancelled":
                if rec.last_notified_stage == "cancelled":
                    rec.status = "closed_cancelled"
                    self.persist_ledger()
                    continue
                if rec.stage_design_reply_count >= MAX_STAGE_DESIGN_REPLIES:
                    rec.last_notified_stage = "cancelled"
                    rec.status = "closed_cancelled"
                    self.persist_ledger()
                    continue
                body = override_body or self._format_stage_design_body(
                    work_item_number=rec.work_item_number,
                    stage="cancelled",
                    design=None,
                )
                sent = self._send_with_reconciliation(
                    rec=rec,
                    reply_date=local_date,
                    bundle_kind="stage_design",
                    body=body,
                    approved_by_teammate=approved_all,
                    forbidden_terms=forbidden_terms,
                    attachment_ids=override_attachments,
                    override_root_id=override_root_id,
                )
                if sent:
                    rec.last_notified_stage = "cancelled"
                    rec.stage_design_reply_count += 1
                    rec.status = "closed_cancelled"
                    posted += 1
                self.persist_ledger()
                continue

            # Acceptance 4: If `done` and verified release overlap on the same day,
            # send ONLY the release reply for the deployed target(s) (no separate `done` reply).
            if new_releases_by_surface:
                ordered_releases = list(new_releases_by_surface.values())
                body = override_body or self._format_release_body(
                    work_item_number=rec.work_item_number,
                    releases=ordered_releases,
                )
                sent = self._send_with_reconciliation(
                    rec=rec,
                    reply_date=local_date,
                    bundle_kind="release",
                    body=body,
                    approved_by_teammate=approved_all,
                    forbidden_terms=forbidden_terms,
                    attachment_ids=override_attachments,
                    override_root_id=override_root_id,
                    surfaces=[r.surface for r in ordered_releases],
                )
                if sent:
                    for rel in ordered_releases:
                        rec.released_surfaces[rel.surface] = {
                            "versionOrBuild": rel.version_or_build,
                            "deployRecordRef": rel.deploy_record_ref,
                            "notifiedDate": local_date,
                        }
                    if latest_stage == "done":
                        rec.last_notified_stage = "done"
                    posted += 1
                self.persist_ledger()
                continue

            # Otherwise, check whether stage or shareable design changed.
            stage_changed = (
                latest_stage is not None and latest_stage != rec.last_notified_stage
            )
            design_changed = (
                latest_design is not None and latest_design.revision != rec.design_revision
            )
            if not stage_changed and not design_changed:
                continue
            if rec.stage_design_reply_count >= MAX_STAGE_DESIGN_REPLIES:
                continue

            refs: list[dict[str, str]] | None = None
            design_to_render = latest_design if design_changed else None
            if design_to_render and design_to_render.same_channel_ref_message_id:
                ref_msg = by_id.get(design_to_render.same_channel_ref_message_id)
                if ref_msg is None or ref_msg.get("deleted"):
                    # Invalid same-channel link -> fail closed, halt.
                    rec.status = "halted"
                    rec.halt_reason = "design_ref_unavailable"
                    self.persist_ledger()
                    continue
                refs = [{"kind": "message", "id": design_to_render.same_channel_ref_message_id}]

            effective_stage = latest_stage or rec.last_notified_stage or "planned"
            body = override_body or self._format_stage_design_body(
                work_item_number=rec.work_item_number,
                stage=effective_stage,
                design=design_to_render,
                has_ref=bool(refs),
            )
            sent = self._send_with_reconciliation(
                rec=rec,
                reply_date=local_date,
                bundle_kind="stage_design",
                body=body,
                approved_by_teammate=approved_all,
                refs=refs,
                forbidden_terms=forbidden_terms,
                attachment_ids=override_attachments,
                override_root_id=override_root_id,
            )
            if sent:
                if stage_changed and latest_stage is not None:
                    rec.last_notified_stage = latest_stage
                if design_changed and latest_design is not None:
                    rec.design_revision = latest_design.revision
                rec.stage_design_reply_count += 1
                posted += 1
            self.persist_ledger()

        return posted

    def _is_release_verified(self, rec: ThreadLedgerRecord, rel: ReleaseEvidence) -> bool:
        if rel.surface not in VALID_SURFACES:
            return False
        if rel.surface in rec.released_surfaces:
            return False
        if not rel.has_inclusion_proof:
            return False
        if rel.audience != "team":
            # Rejects owner_only (e.g. momo-owner-evidence) and staging feeds.
            return False
        if not rel.version_or_build or not rel.version_or_build.strip():
            return False
        if not rel.deploy_record_ref or not rel.deploy_record_ref.strip():
            return False
        return True

    def _format_stage_design_body(
        self,
        *,
        work_item_number: int,
        stage: str,
        design: DesignUpdate | None,
        has_ref: bool = False,
    ) -> str:
        lines: list[str] = []
        stage_label = STAGE_LABELS_KO[stage]
        if stage == "done":
            lines.append(f"연결된 업무 #{work_item_number} 단계가 「{stage_label}」로 바뀌었어요.")
            lines.append("작업은 끝났고 아직 팀 기기에는 반영 전이에요. 실제 배포가 확인되면 기기별로 다시 알려 드릴게요.")
        elif stage == "cancelled":
            lines.append(f"연결된 업무 #{work_item_number} 단계가 「{stage_label}」로 바뀌었어요.")
            lines.append("이 건은 진행하지 않기로 정리되어 추가 반영 안내는 나가지 않아요.")
        else:
            lines.append(f"연결된 업무 #{work_item_number} 단계: {stage_label}")

        if design is not None and design.shareable:
            if has_ref:
                lines.append(f"예상 시안({design.revision}): {design.summary} ({{{{ref:1}}}})")
            else:
                lines.append(f"예상 시안({design.revision}): {design.summary}")
        return "\n".join(lines)

    def _format_release_body(
        self,
        *,
        work_item_number: int,
        releases: list[ReleaseEvidence],
    ) -> str:
        if len(releases) == 1:
            rel = releases[0]
            label = SURFACE_LABELS_KO[rel.surface]
            return (
                f"연결된 업무 #{work_item_number} 내용이 {label}({rel.version_or_build})에 반영되었어요. "
                "최신 판으로 갱신한 뒤 확인해 주세요."
            )
        parts = [f"{SURFACE_LABELS_KO[r.surface]}({r.version_or_build})" for r in releases]
        joined = " · ".join(parts)
        return (
            f"연결된 업무 #{work_item_number} 내용이 {joined}에 반영되었어요. "
            "최신 판으로 갱신한 뒤 확인해 주세요."
        )

    def _send_with_reconciliation(
        self,
        *,
        rec: ThreadLedgerRecord,
        reply_date: str,
        bundle_kind: str,
        body: str,
        approved_by_teammate: bool,
        refs: list[dict[str, str]] | None = None,
        forbidden_terms: list[str] | None = None,
        attachment_ids: list[str] | None = None,
        override_root_id: str | None = None,
        surfaces: list[str] | None = None,
    ) -> bool:
        """Reserve clientMsgId before send, enforce safety, reconcile on response loss."""
        if not approved_by_teammate:
            return False
        if rec.total_reply_count >= MAX_TOTAL_REPLIES:
            return False

        target_root_id = override_root_id if override_root_id is not None else rec.root_message_id
        if target_root_id != rec.root_message_id or not _is_valid_uuid(target_root_id):
            return False

        violations = validate_channel_visible_body(
            body,
            forbidden_terms=forbidden_terms,
            attachment_ids=attachment_ids,
            refs=refs,
        )
        if violations:
            return False

        client_msg_id = make_client_msg_id(
            rec.workspace_id,
            rec.channel_id,
            rec.root_message_id,
            reply_date,
            bundle_kind,
        )
        body_hash = _body_sha256(body)

        existing_entry = next(
            (e for e in rec.reply_log if e.client_msg_id == client_msg_id),
            None,
        )
        if existing_entry is not None:
            if existing_entry.status == "sent":
                return False
            if existing_entry.status == "hold_reconcile":
                return False
            entry = existing_entry
        else:
            # Reserve key in private ops ledger BEFORE calling oort_message_post.
            entry = ReplyLogEntry(
                reply_date=reply_date,
                bundle_kind=bundle_kind,
                client_msg_id=client_msg_id,
                status="pending",
                approved_body_hash=body_hash,
                surfaces=list(surfaces or []),
            )
            rec.reply_log.append(entry)
            self.persist_ledger()

        try:
            resp = self.port.oort_message_post(
                channel_id=rec.channel_id,
                client_msg_id=client_msg_id,
                body=body,
                root_id=target_root_id,
                refs=refs,
                attachment_ids=attachment_ids,
            )
            entry.status = "sent"
            entry.message_id = resp["messageId"]
            entry.message_seq = resp["seq"]
            rec.total_reply_count += 1
            return True
        except ResponseLostError:
            return self._reconcile_after_response_loss(
                rec=rec,
                entry=entry,
                body=body,
                target_root_id=target_root_id,
                refs=refs,
            )
        except (PortUnavailableError, ValueError) as exc:
            rec.status = "halted"
            rec.halt_reason = str(exc)
            return False

    def _reconcile_after_response_loss(
        self,
        *,
        rec: ThreadLedgerRecord,
        entry: ReplyLogEntry,
        body: str,
        target_root_id: str,
        refs: list[dict[str, str]] | None,
    ) -> bool:
        """Inspect original thread via oort_conversation_read; retry with same key or hold."""
        try:
            conv = self.port.oort_conversation_read(channel_id=rec.channel_id)
        except PortUnavailableError:
            entry.status = "hold_reconcile"
            rec.status = "hold_reconcile"
            rec.halt_reason = "reconcile_unverifiable"
            self.persist_ledger()
            return False

        known_ids = {e.message_id for e in rec.reply_log if e.message_id is not None}
        matched = [
            m
            for m in conv["messages"]
            if m["rootId"] == target_root_id
            and m["authorId"] == self.port.agent_member_id
            and not m.get("deleted")
            and m["id"] not in known_ids
            and m["body"] == body
        ]
        if len(matched) == 1:
            entry.status = "sent"
            entry.message_id = matched[0]["id"]
            entry.message_seq = matched[0]["seq"]
            rec.total_reply_count += 1
            self.persist_ledger()
            return True
        if len(matched) > 1:
            entry.status = "hold_reconcile"
            rec.status = "hold_reconcile"
            rec.halt_reason = "reconcile_ambiguous"
            self.persist_ledger()
            return False

        # Confirmed absent on server: retry ONCE with the exact same clientMsgId.
        try:
            resp = self.port.oort_message_post(
                channel_id=rec.channel_id,
                client_msg_id=entry.client_msg_id,
                body=body,
                root_id=target_root_id,
                refs=refs,
            )
            entry.status = "sent"
            entry.message_id = resp["messageId"]
            entry.message_seq = resp["seq"]
            rec.total_reply_count += 1
            self.persist_ledger()
            return True
        except (ResponseLostError, PortUnavailableError, ValueError):
            entry.status = "hold_reconcile"
            rec.status = "hold_reconcile"
            rec.halt_reason = "reconcile_retry_failed"
            self.persist_ledger()
            return False


def _dt(year: int, month: int, day: int, hour: int, minute: int = 0) -> datetime:
    return datetime(year, month, day, hour, minute, tzinfo=ZoneInfo("Asia/Seoul"))


def run_scenario_matrix() -> list[dict[str, Any]]:
    """Run all required mock conversation scenarios and return structured results."""
    ws_id = "00000000-0000-4000-8000-000000000001"
    qa_ch = "00000000-0000-4000-8000-000000000010"
    other_ch = "00000000-0000-4000-8000-000000000020"
    agent_id = "00000000-0000-4000-8000-000000000099"
    reporter_a = "00000000-0000-4000-8000-000000000101"
    reporter_b = "00000000-0000-4000-8000-000000000102"

    results: list[dict[str, Any]] = []

    def record(name: str, summary: str, expected: int, actual: int) -> None:
        results.append(
            {
                "scenario": name,
                "input": summary,
                "expected": expected,
                "actual": actual,
                "pass": expected == actual,
            }
        )

    # 1. 재처리 (Reprocessing) -> 추가 답 0건
    port = MockAgentPort(ws_id, agent_id, {qa_ch})
    runner = QaThreadUpdateRunner(port, allowed_workspace_id=ws_id, allowed_channel_id=qa_ch)
    m1 = port.seed_message(qa_ch, reporter_a, "검색 입력창이 좁아져요", message_id="00000000-0000-4000-8000-000000001001")
    first = runner.poll_and_intake(
        _dt(2026, 12, 16, 10, 0),
        bindings={m1.message_id: TeammateBinding(ws_id, qa_ch, m1.message_id, 901, qa_ch)},
    )
    assert first == 1
    repoll = runner.poll_and_intake(_dt(2026, 12, 16, 10, 5))
    runner.submit_fact(DailyFactInput(m1.message_id, _dt(2026, 12, 16, 16, 0), stage="in_progress"))
    b1 = runner.run_daily_batch(_dt(2026, 12, 16, 17, 0))
    assert b1 == 1
    runner.submit_fact(DailyFactInput(m1.message_id, _dt(2026, 12, 16, 17, 0), stage="in_progress"))
    b1_re = runner.run_daily_batch(_dt(2026, 12, 16, 17, 0))
    record("재처리", "같은 원글 재수집 + 같은 날 17시 배치 재실행", 0, repoll + b1_re)

    # 2. 중복 제보 (Duplicate report) -> 추가 답 0건
    port = MockAgentPort(ws_id, agent_id, {qa_ch})
    runner = QaThreadUpdateRunner(port, allowed_workspace_id=ws_id, allowed_channel_id=qa_ch)
    orig = port.seed_message(qa_ch, reporter_a, "알림 배지가 안 사라져요", message_id="00000000-0000-4000-8000-000000002001")
    runner.poll_and_intake(
        _dt(2026, 12, 16, 10, 0),
        bindings={orig.message_id: TeammateBinding(ws_id, qa_ch, orig.message_id, 902, qa_ch)},
    )
    dup = port.seed_message(qa_ch, reporter_b, "저도 알림 배지가 그대로예요", message_id="00000000-0000-4000-8000-000000002002")
    dup_added = runner.poll_and_intake(
        _dt(2026, 12, 16, 11, 0),
        bindings={dup.message_id: TeammateBinding(ws_id, qa_ch, dup.message_id, duplicate_of_root_id=orig.message_id)},
    )
    record("중복 제보", "기존 QA 원글과 같은 문제를 다른 글로 제보", 0, dup_added)

    # 3. 상태 변화 없음 (No state change) -> 추가 답 0건
    port = MockAgentPort(ws_id, agent_id, {qa_ch})
    runner = QaThreadUpdateRunner(port, allowed_workspace_id=ws_id, allowed_channel_id=qa_ch)
    m3 = port.seed_message(qa_ch, reporter_a, "파일 미리보기가 느려요", message_id="00000000-0000-4000-8000-000000003001")
    runner.poll_and_intake(
        _dt(2026, 12, 16, 10, 0),
        bindings={m3.message_id: TeammateBinding(ws_id, qa_ch, m3.message_id, 903, qa_ch)},
    )
    runner.submit_fact(DailyFactInput(m3.message_id, _dt(2026, 12, 16, 15, 0), stage="planned"))
    assert runner.run_daily_batch(_dt(2026, 12, 16, 17, 0)) == 1
    runner.submit_fact(DailyFactInput(m3.message_id, _dt(2026, 12, 17, 15, 0), stage="planned"))
    no_change = runner.run_daily_batch(_dt(2026, 12, 17, 17, 0))
    record("상태 변화 없음", "다음 날 17시 점검에서 단계·시안 판 동일", 0, no_change)

    # 4. PR 병합만 (PR merged only, no deploy) -> 반영 추가 답 0건
    port = MockAgentPort(ws_id, agent_id, {qa_ch})
    runner = QaThreadUpdateRunner(port, allowed_workspace_id=ws_id, allowed_channel_id=qa_ch)
    m4 = port.seed_message(qa_ch, reporter_a, "글꼴 크기가 들쭉날쭉해요", message_id="00000000-0000-4000-8000-000000004001")
    runner.poll_and_intake(
        _dt(2026, 12, 16, 10, 0),
        bindings={m4.message_id: TeammateBinding(ws_id, qa_ch, m4.message_id, 904, qa_ch)},
    )
    runner.submit_fact(DailyFactInput(m4.message_id, _dt(2026, 12, 16, 16, 0), stage="done"))
    assert runner.run_daily_batch(_dt(2026, 12, 16, 17, 0)) == 1
    # PR merged on track/engine without deploy record -> 0 release replies
    runner.submit_fact(
        DailyFactInput(
            m4.message_id,
            _dt(2026, 12, 17, 16, 0),
            releases=[
                ReleaseEvidence(
                    surface="desktop",
                    confirmed_at=_dt(2026, 12, 17, 16, 0),
                    has_inclusion_proof=True,
                    audience="team",
                    version_or_build="0.1.99",
                    deploy_record_ref="",  # no deployment record yet
                )
            ],
        )
    )
    pr_only = runner.run_daily_batch(_dt(2026, 12, 17, 17, 0))
    record("PR 병합만", "완료 안내 뒤 배포 기록 없이 PR 병합만 확인", 0, pr_only)

    # 5. owner 전용 빌드 (Owner-only evidence build) -> 추가 답 0건
    port = MockAgentPort(ws_id, agent_id, {qa_ch})
    runner = QaThreadUpdateRunner(port, allowed_workspace_id=ws_id, allowed_channel_id=qa_ch)
    m5 = port.seed_message(qa_ch, reporter_a, "폰에서 스레드 스크롤이 튀어요", message_id="00000000-0000-4000-8000-000000005001")
    runner.poll_and_intake(
        _dt(2026, 12, 16, 10, 0),
        bindings={m5.message_id: TeammateBinding(ws_id, qa_ch, m5.message_id, 905, qa_ch)},
    )
    runner.submit_fact(
        DailyFactInput(
            m5.message_id,
            _dt(2026, 12, 16, 16, 0),
            releases=[
                ReleaseEvidence(
                    surface="phone",
                    confirmed_at=_dt(2026, 12, 16, 16, 0),
                    has_inclusion_proof=True,
                    audience="owner_only",
                    version_or_build="3998",
                    deploy_record_ref="tf-owner-evidence-3998",
                )
            ],
        )
    )
    owner_only = runner.run_daily_batch(_dt(2026, 12, 16, 17, 0))
    record("owner 전용 빌드", "momo-owner-evidence 1인 증거 빌드 업로드만 확인", 0, owner_only)

    # 6. 채널 이탈 (Agent removed from QA channel) -> 추가 답 0건
    port = MockAgentPort(ws_id, agent_id, {qa_ch})
    runner = QaThreadUpdateRunner(port, allowed_workspace_id=ws_id, allowed_channel_id=qa_ch)
    m6 = port.seed_message(qa_ch, reporter_a, "첨부 미리보기가 닫혀요", message_id="00000000-0000-4000-8000-000000006001")
    runner.poll_and_intake(
        _dt(2026, 12, 16, 10, 0),
        bindings={m6.message_id: TeammateBinding(ws_id, qa_ch, m6.message_id, 906, qa_ch)},
    )
    port.remove_agent_from_channel(qa_ch)
    runner.submit_fact(DailyFactInput(m6.message_id, _dt(2026, 12, 16, 16, 0), stage="in_progress"))
    left_ch = runner.run_daily_batch(_dt(2026, 12, 16, 17, 0))
    record("채널 이탈", "에이전트가 허용 채널에서 빠진 뒤 17시 점검 실행", 0, left_ch)

    # 7. 데스크탑 먼저, 폰 다음 날 반영 (B3) -> 각 1회 (총 2회 반영 답)
    port = MockAgentPort(ws_id, agent_id, {qa_ch})
    runner = QaThreadUpdateRunner(port, allowed_workspace_id=ws_id, allowed_channel_id=qa_ch)
    m7 = port.seed_message(qa_ch, reporter_a, "단축키가 간헐적으로 안 먹어요", message_id="00000000-0000-4000-8000-000000007001")
    runner.poll_and_intake(
        _dt(2026, 12, 16, 10, 0),
        bindings={m7.message_id: TeammateBinding(ws_id, qa_ch, m7.message_id, 907, qa_ch)},
    )
    runner.submit_fact(
        DailyFactInput(
            m7.message_id,
            _dt(2026, 12, 16, 16, 30),
            releases=[
                ReleaseEvidence(
                    surface="desktop",
                    confirmed_at=_dt(2026, 12, 16, 16, 30),
                    has_inclusion_proof=True,
                    audience="team",
                    version_or_build="0.1.99",
                    deploy_record_ref="next-feed-0.1.99",
                )
            ],
        )
    )
    d1_desktop = runner.run_daily_batch(_dt(2026, 12, 16, 17, 0))
    runner.submit_fact(
        DailyFactInput(
            m7.message_id,
            _dt(2026, 12, 17, 15, 30),
            releases=[
                ReleaseEvidence(
                    surface="phone",
                    confirmed_at=_dt(2026, 12, 17, 15, 30),
                    has_inclusion_proof=True,
                    audience="team",
                    version_or_build="3999",
                    deploy_record_ref="tf-team-3999",
                )
            ],
        )
    )
    d2_phone = runner.run_daily_batch(_dt(2026, 12, 17, 17, 0))
    record("데스크탑 먼저 반영(D1)", "팀 판 0.1.99 배포 4근거 확인 뒤 17시 배치", 1, d1_desktop)
    record("폰 다음 날 반영(D2)", "TestFlight 팀 빌드 3999 배포 4근거 확인 뒤 다음 날 17시 배치", 1, d2_phone)

    # 8. B1 시안+단계 묶음 1답 + B2 취소 뒤 반영 0건
    port = MockAgentPort(ws_id, agent_id, {qa_ch})
    runner = QaThreadUpdateRunner(port, allowed_workspace_id=ws_id, allowed_channel_id=qa_ch)
    ref_msg = port.seed_message(qa_ch, reporter_b, "예상 시안 정리 글", message_id="00000000-0000-4000-8000-000000008000")
    m8 = port.seed_message(qa_ch, reporter_a, "사이드바 접기 동작 확인 부탁해요", message_id="00000000-0000-4000-8000-000000008001")
    runner.poll_and_intake(
        _dt(2026, 12, 16, 10, 0),
        bindings={
            ref_msg.message_id: TeammateBinding(ws_id, qa_ch, ref_msg.message_id),
            m8.message_id: TeammateBinding(ws_id, qa_ch, m8.message_id, 908, qa_ch),
        },
    )
    runner.submit_fact(
        DailyFactInput(
            m8.message_id,
            _dt(2026, 12, 16, 15, 0),
            stage="in_progress",
            design=DesignUpdate(
                revision="v1",
                summary="접기 단추를 왼쪽 위 고정 자리로 옮겨요",
                shareable=True,
                same_channel_ref_message_id=ref_msg.message_id,
            ),
        )
    )
    b1_design_stage = runner.run_daily_batch(_dt(2026, 12, 16, 17, 0))
    runner.submit_fact(DailyFactInput(m8.message_id, _dt(2026, 12, 17, 15, 0), stage="cancelled"))
    b2_cancel = runner.run_daily_batch(_dt(2026, 12, 17, 17, 0))
    runner.submit_fact(
        DailyFactInput(
            m8.message_id,
            _dt(2026, 12, 18, 15, 0),
            releases=[
                ReleaseEvidence(
                    surface="web",
                    confirmed_at=_dt(2026, 12, 18, 15, 0),
                    has_inclusion_proof=True,
                    audience="team",
                    version_or_build="v0.1.99",
                    deploy_record_ref="web-deploy-99",
                )
            ],
        )
    )
    after_cancel = runner.run_daily_batch(_dt(2026, 12, 18, 17, 0))
    record("B1 시안+단계 묶음", "공유 허용 예상 시안+같은 채널 참조+진행 중을 하루 1답으로 묶음", 1, b1_design_stage)
    record("B2 취소 안내", "업무 취소 확인 뒤 17시 배치", 1, b2_cancel)
    record("취소 뒤 반영 차단", "취소 안내 뒤 웹 반영 입력이 들어와도 추가 답 차단", 0, after_cancel)

    # 9. 하루 안 완료+배포 겹침 -> 반영 1답만
    port = MockAgentPort(ws_id, agent_id, {qa_ch})
    runner = QaThreadUpdateRunner(port, allowed_workspace_id=ws_id, allowed_channel_id=qa_ch)
    m9 = port.seed_message(qa_ch, reporter_a, "웹 표 줄간격이 좁아요", message_id="00000000-0000-4000-8000-000000009001")
    runner.poll_and_intake(
        _dt(2026, 12, 16, 10, 0),
        bindings={m9.message_id: TeammateBinding(ws_id, qa_ch, m9.message_id, 909, qa_ch)},
    )
    runner.submit_fact(
        DailyFactInput(
            m9.message_id,
            _dt(2026, 12, 16, 16, 0),
            stage="done",
            releases=[
                ReleaseEvidence(
                    surface="web",
                    confirmed_at=_dt(2026, 12, 16, 16, 30),
                    has_inclusion_proof=True,
                    audience="team",
                    version_or_build="v0.1.99",
                    deploy_record_ref="web-deploy-99",
                )
            ],
        )
    )
    overlap = runner.run_daily_batch(_dt(2026, 12, 16, 17, 0))
    record("완료+배포 같은 날 겹침", "같은 날 완료와 웹 배포가 함께 확인되면 반영 1답만 전송", 1, overlap)

    # 10. 17시 이후 늦은 확인 -> 당일 0건, 다음 평일 17시 1건
    port = MockAgentPort(ws_id, agent_id, {qa_ch})
    runner = QaThreadUpdateRunner(port, allowed_workspace_id=ws_id, allowed_channel_id=qa_ch)
    m10 = port.seed_message(qa_ch, reporter_a, "이모지 검색이 늦게 열려요", message_id="00000000-0000-4000-8000-000000010001")
    runner.poll_and_intake(
        _dt(2026, 12, 18, 10, 0),  # 금요일
        bindings={m10.message_id: TeammateBinding(ws_id, qa_ch, m10.message_id, 910, qa_ch)},
    )
    runner.submit_fact(DailyFactInput(m10.message_id, _dt(2026, 12, 18, 17, 15), stage="in_progress"))
    fri_batch = runner.run_daily_batch(_dt(2026, 12, 18, 17, 0))
    sat_batch = runner.run_daily_batch(_dt(2026, 12, 19, 17, 0))
    mon_batch = runner.run_daily_batch(_dt(2026, 12, 21, 17, 0))
    record("늦은 확인 당일·주말 이월", "금요일 17:15 확인 → 금요일·토요일 배치 0건", 0, fri_batch + sat_batch)
    record("늦은 확인 다음 평일 발송", "이월된 확인이 월요일 17시 배치에서 1답 발송", 1, mon_batch)

    # 11. 빌드 공지(#4793) · 자기 답 · 다른 채널 업무 연결 제외/중단 -> 0건
    port = MockAgentPort(ws_id, agent_id, {qa_ch, other_ch})
    runner = QaThreadUpdateRunner(port, allowed_workspace_id=ws_id, allowed_channel_id=qa_ch)
    port.seed_message(qa_ch, reporter_a, "[업데이트 소식] v0.1.99 변경 안내", is_build_announcement=True)
    port.seed_message(qa_ch, agent_id, "에이전트 자기 답", author_kind="agent")
    other_msg = port.seed_message(qa_ch, reporter_a, "다른 채널 업무로 잘못 연결된 글", message_id="00000000-0000-4000-8000-000000011001")
    excluded = runner.poll_and_intake(
        _dt(2026, 12, 16, 10, 0),
        bindings={other_msg.message_id: TeammateBinding(ws_id, qa_ch, other_msg.message_id, 911, other_ch)},
    )
    record("공지·자기 답·잘못된 연결 제외", "#4793 빌드 공지 + 자기 답 + 다른 채널 업무 번호 매칭", 0, excluded)

    # 12. 응답 유실 대조 (서버 반영 뒤 응답 유실 → 대조 마감, 중복 발송 0건)
    port = MockAgentPort(ws_id, agent_id, {qa_ch})
    runner = QaThreadUpdateRunner(port, allowed_workspace_id=ws_id, allowed_channel_id=qa_ch)
    m12 = port.seed_message(qa_ch, reporter_a, "답글 열기가 느려요", message_id="00000000-0000-4000-8000-000000012001")
    port.fail_next_post_mode = "drop_after_commit"
    reconciled_intake = runner.poll_and_intake(
        _dt(2026, 12, 16, 10, 0),
        bindings={m12.message_id: TeammateBinding(ws_id, qa_ch, m12.message_id, 912, qa_ch)},
    )
    actual_on_server = len(port.agent_replies_for_root(qa_ch, m12.message_id))
    record("응답 유실 뒤 원글 대조", "게시 커밋 뒤 응답 유실 → 대화 대조로 중복 없이 1답 확정", 1, actual_on_server if reconciled_intake == 1 else -1)

    return results


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Isolated mock-conversation verifier for #7510 QA thread updates."
    )
    parser.add_argument(
        "--scenario-matrix",
        action="store_true",
        help="Run all mock QA scenarios and print a Markdown summary table.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit scenario matrix results as JSON.",
    )
    args = parser.parse_args(argv)

    if not args.scenario_matrix and not args.json:
        parser.print_help()
        return 0

    rows = run_scenario_matrix()
    if args.json:
        print(json.dumps(rows, ensure_ascii=False, indent=2))
    else:
        print("| 시나리오 | 입력 요약 | 기대 답 수 | 실제 답 수 | 판정 |")
        print("|---|---|---:|---:|---|")
        for row in rows:
            verdict = "PASS" if row["pass"] else "FAIL"
            print(
                f"| {row['scenario']} | {row['input']} | {row['expected']} | {row['actual']} | {verdict} |"
            )

    failed = [r for r in rows if not r["pass"]]
    if failed:
        print(f"FAIL: {len(failed)} scenario(s) failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
