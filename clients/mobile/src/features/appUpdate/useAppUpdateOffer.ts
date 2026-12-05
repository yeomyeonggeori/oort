import {useEffect, useState} from 'react';
import {AppState, type AppStateStatus} from 'react-native';
import {nativeBuildVersion} from 'expo-application';

import {loadIosFeed, offerFor, parseBuild, type AppUpdateOffer} from './feed';

function sameOffer(a: AppUpdateOffer | null, b: AppUpdateOffer | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.version === b.version &&
    a.latestBuild === b.latestBuild &&
    a.currentBuild === b.currentBuild &&
    a.testflight === b.testflight
  );
}

/**
 * 새 판 제안. 아직 읽는 중이거나 읽지 못했거나 이미 최신이면 `null` 이다: 화면은
 * 「없음」과 「모름」을 구별하지 않는다(`feed.ts` 머리말). 홈 배너와 프로필 배너가
 * 같은 값을 읽고, 요청은 `loadIosFeed` 의 캐시가 하나로 모은다. 앱이 앞으로 돌아올
 * 때(`AppState` `active`) 기억이 낡았으면 다시 읽는다(#6014).
 */
export function useAppUpdateOffer(): AppUpdateOffer | null {
  const [offer, setOffer] = useState<AppUpdateOffer | null>(null);
  useEffect(() => {
    let live = true;
    const refresh = () => {
      void loadIosFeed().then(feed => {
        if (!live) return;
        const next = offerFor(feed, parseBuild(nativeBuildVersion));
        setOffer(prev => (sameOffer(prev, next) ? prev : next));
      });
    };
    refresh();
    const subscription = AppState.addEventListener('change', (next: AppStateStatus) => {
      if (next === 'active') refresh();
    });
    return () => {
      live = false;
      subscription.remove();
    };
  }, []);
  return offer;
}
