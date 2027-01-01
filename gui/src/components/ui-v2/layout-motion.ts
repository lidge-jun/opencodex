import { domAnimation, domMax } from "motion/react";

export const layoutMotion = { ...domAnimation, layout: domMax.layout };
export const draggableMotion = domMax;
