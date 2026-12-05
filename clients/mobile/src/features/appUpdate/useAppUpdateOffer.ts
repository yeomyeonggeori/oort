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
 * 새 판 제안. 처음 읽는 중이거나 처음 읽기를 못 했거나 이미 최신이면 `null` 이다.
 * 이미 띠가 보이는 상태에서 앞으로 돌아와(`AppState` `active`) 다시 읽을 때 실패하면
 * 직전 제안을 유지하고(#6387), 성공해서 새 판이 없으면 지운다. 홈 배너와 프로필 배너가
 * 같은 값을 읽고, 요청은 `loadIosFeed` 의 캐시가 하나로 모은다(#6014).
 */
export function useAppUpdateOffer(): AppUpdateOffer | null {
  const [offer, setOffer] = useState<AppUpdateOffer | null>(null);
  useEffect(() => {
    let live = true;
    const refresh = () => {
      void loadIosFeed().then(feed => {
        if (!live || feed === null) return;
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
