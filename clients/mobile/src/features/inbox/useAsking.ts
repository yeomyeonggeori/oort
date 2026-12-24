import {useEffect, useRef} from 'react';

/** 묻는 동안을 알린다(#8202). 답했거나 취소했을 때도, 묻던 줄이 걷혔을 때도 끝난 것이다. */
export function useAsking(asking: boolean, onAsking: ((asking: boolean) => void) | undefined): void {
  const tell = useRef(onAsking);
  tell.current = onAsking;
  useEffect(() => {
    if (!asking) return undefined;
    tell.current?.(true);
    return () => tell.current?.(false);
  }, [asking]);
}
