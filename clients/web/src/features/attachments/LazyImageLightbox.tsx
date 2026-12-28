import { lazyDialog } from "@/features/common/lazyDialog";

/** 사진 크게 보기는 처음 누를 때 받는다(#8029): 대화는 작은 그림만으로 선다. 사진에 마우스가 올라오면 미리 받는다. */
export const ImageLightbox = lazyDialog(() => import("./ImageLightbox").then((m) => m.ImageLightbox), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});
