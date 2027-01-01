import type { ReleaseNote } from "../model";

// 글은 일곱 언어 사전의 releaseNotes.v0157에 있어요. 등록 순서는 notes/README.md를 봐요.
// 차단 #8641 · #8642 · #8656, 알림과 채널 카드 #8640, 내 프로필 #8646, 이모티콘 #8655.
// 그 밖에 바뀐 점은 대화 #8648 · #8643, 에이전트 #8643, 설정 #8640 · #8646이에요.
export const RELEASE_NOTE_0_1_57: ReleaseNote = {
  version: "0.1.57",
  releasedOn: "2027-01-02",
  phoneBuild: 3122,
  desktopFrom: ["0.1.57"],
  summary: "releaseNotes.v0157.summary",
  items: [
    {
      id: "blockPeople",
      surfaces: ["phone", "desktop"],
      icon: "shield-check",
      title: "releaseNotes.v0157.blockPeopleTitle",
      changed: "releaseNotes.v0157.blockPeopleChanged",
      tryIt: "releaseNotes.v0157.blockPeopleTryIt",
    },
    {
      id: "muteDuration",
      surfaces: ["phone", "desktop"],
      icon: "bell",
      title: "releaseNotes.v0157.muteDurationTitle",
      changed: "releaseNotes.v0157.muteDurationChanged",
      tryIt: "releaseNotes.v0157.muteDurationTryIt",
    },
    {
      id: "editProfile",
      surfaces: ["phone"],
      title: "releaseNotes.v0157.editProfileTitle",
      changed: "releaseNotes.v0157.editProfileChanged",
      tryIt: "releaseNotes.v0157.editProfileTryIt",
    },
    {
      id: "channelCard",
      surfaces: ["desktop"],
      icon: "hash",
      title: "releaseNotes.v0157.channelCardTitle",
      changed: "releaseNotes.v0157.channelCardChanged",
      tryIt: "releaseNotes.v0157.channelCardTryIt",
    },
    {
      id: "suggestions",
      surfaces: ["phone", "desktop"],
      icon: "smile",
      title: "releaseNotes.v0157.suggestionsTitle",
      changed: "releaseNotes.v0157.suggestionsChanged",
      tryIt: "releaseNotes.v0157.suggestionsTryIt",
    },
  ],
  others: [
    {
      id: "conversations",
      title: "releaseNotes.topic.conversations",
      lines: ["releaseNotes.v0157.conversationsLine1", "releaseNotes.v0157.conversationsLine2"],
    },
    {
      id: "agents",
      title: "releaseNotes.topic.agents",
      lines: ["releaseNotes.v0157.agentsLine1", "releaseNotes.v0157.agentsLine2"],
    },
    {
      id: "settings",
      title: "releaseNotes.topic.settings",
      lines: ["releaseNotes.v0157.settingsLine1", "releaseNotes.v0157.settingsLine2"],
    },
  ],
};
