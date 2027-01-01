import type { Story } from "../story";
import { MOBILE } from "./mobile";
import { PAYMENTS } from "./payments";
import { PLATFORM } from "./platform";
import { WEB } from "./web";

export const STORIES: Story[] = [...PAYMENTS, ...WEB, ...MOBILE, ...PLATFORM];
