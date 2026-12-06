import bg1 from './204510.jpg';
import bg2 from './294212.jpg';
import bg3 from './210273.jpg';
import bg4 from './581816.jpg';
import bg5 from './562612.jpg';
import bg6 from './654014.png';

export interface LauncherBackground {
  id: string;
  src: string;
  title: string;
  position: string;
}

export const LAUNCHER_BACKGROUNDS: readonly LauncherBackground[] = [
  {id: 'aurora-peaks', src: bg1, title: 'Aurora over the Peaks', position: 'center 35%'},
  {id: 'sovngarde', src: bg2, title: 'Hall of Valor', position: 'center 30%'},
  {id: 'twin-moons', src: bg3, title: 'Masser & Secunda', position: 'center 25%'},
  {id: 'frost-road', src: bg4, title: 'Road to Frostveil', position: 'center 45%'},
  {id: 'high-dusk', src: bg5, title: 'High Hrothgar Dusk', position: 'center 40%'},
  {id: 'emerald-sky', src: bg6, title: 'Emerald Northern Lights', position: 'center 30%'},
];

export function pickRandomBackgroundIndex(): number {
  return Math.floor(Math.random() * LAUNCHER_BACKGROUNDS.length);
}
