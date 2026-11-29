import { RedisClient } from '@devvit/public-api';
import { 
  GameState, 
  PlayerStats, 
  Relic, 
  Feat, 
  DailyRecord, 
  LeaderboardEntry,
  TavernTipJar,
  VoiceId,
  DiceSkinId
} from '../shared/types.js';
import { 
  DEFAULT_STATS, 
  ALL_RELICS, 
  ALL_FEATS, 
  XP_PER_LEVEL, 
  MAX_LEVEL,
  VOICES,
  DICE_SKINS
} from '../shared/constants.js';

export class RedisStore {
  constructor(private redis: RedisClient) {}

  private userKey(userId: string): string {
    return `user:${userId}`;
  }

  private statsKey(userId: string): string {
    return `stats:${userId}`;
  }

  private dailyKey(userId: string, dateStr: string): string {
    return `daily:${userId}:${dateStr}`;
  }

  private tipJarKey(): string {
    return 'tavern:tipjar';
  }

  private leaderboardKey(type: 'daily' | 'weekly' | 'alltime', dateStr: string): string {
    return `leaderboard:${type}:${dateStr}`;
  }

  async getGameState(userId: string): Promise<GameState> {
    const raw = await this.redis.get(this.userKey(userId));
    if (!raw) {
      return this.createDefaultGameState(userId);
    }
    try {
      return JSON.parse(raw) as GameState;
    } catch {
      return this.createDefaultGameState(userId);
    }
  }

  async saveGameState(userId: string, state: GameState): Promise<void> {
    await this.redis.set(this.userKey(userId), JSON.stringify(state));
  }

  private async createDefaultGameState(userId: string): Promise<GameState> {
    const state: GameState = {
      userId,
      stats: { ...DEFAULT_STATS },
      inventory: {
        relics: [],
        chestRelicsCount: 0,
        unlockedVoices: ['tavern_upright', 'tavern_lute'],
        equippedVoice: 'tavern_upright',
        unlockedDiceSkins: ['tavern_gold'],
        equippedDiceSkin: 'tavern_gold',
        chestsToday: 0,
        lastChestResetDate: new Date().toISOString().split('T')[0]
      },
      settings: {
        sfxVolume: 0.8,
        musicVolume: 0.5,
        synthVoice: 'tavern_upright',
        diceSkin: 'tavern_gold'
      }
    };
    await this.saveGameState(userId, state);
    return state;
  }

  async getDailyRecord(userId: string, dateStr: string): Promise<DailyRecord> {
    const raw = await this.redis.get(this.dailyKey(userId, dateStr));
    if (!raw) {
      return {
        date: dateStr,
        roll: null,
        rerollsUsed: 0,
        seed: '',
        completed: false,
        score: 0,
        accuracy: 0,
        xpEarned: 0,
        clearsCount: 0,
        bestAccuracy: 0,
        bestScore: 0,
        grade: 'F',
        notesHit: 0,
        notesTotal: 0
      };
    }
    try {
      return JSON.parse(raw) as DailyRecord;
    } catch {
      return {
        date: dateStr,
        roll: null,
        rerollsUsed: 0,
        seed: '',
        completed: false,
        score: 0,
        accuracy: 0,
        xpEarned: 0,
        clearsCount: 0,
        bestAccuracy: 0,
        bestScore: 0,
        grade: 'F',
        notesHit: 0,
        notesTotal: 0
      };
    }
  }

  async saveDailyRecord(userId: string, record: DailyRecord): Promise<void> {
    await this.redis.set(this.dailyKey(userId, record.date), JSON.stringify(record));
  }

  async recordPlay(
    userId: string,
    dateStr: string,
    roll: number,
    accuracy: number,
    score: number,
    grade: string,
    notesHit: number,
    notesTotal: number,
    passed: boolean
  ): Promise<{ xpEarned: number; newStats: PlayerStats; levelUp: boolean }> {
    const state = await this.getGameState(userId);
    const daily = await this.getDailyRecord(userId, dateStr);

    daily.roll = roll;
    daily.score = score;
    daily.accuracy = accuracy;
    daily.grade = grade;
    daily.notesHit = notesHit;
    daily.notesTotal = notesTotal;

    if (accuracy > daily.bestAccuracy) {
      daily.bestAccuracy = accuracy;
      daily.bestScore = score;
    }

    let xpEarned = 0;
    if (passed) {
      if (!daily.completed) {
        daily.completed = true;
        state.stats.streakCurrent += 1;
        if (state.stats.streakCurrent > state.stats.streakBest) {
          state.stats.streakBest = state.stats.streakCurrent;
        }
      }

      // Calculate base XP with diminishing returns based on prior clears today (Issue #44 fix)
      const clearsBeforeThisPlay = daily.clearsCount || 0;
      let diminishingMultiplier = 1.0;
      if (clearsBeforeThisPlay === 1) {
        diminishingMultiplier = 0.5; // Clear #2: 50% XP
      } else if (clearsBeforeThisPlay === 2) {
        diminishingMultiplier = 0.25; // Clear #3: 25% XP
      } else if (clearsBeforeThisPlay >= 3) {
        diminishingMultiplier = 0.1; // Clear #4+: 10% XP floor
      }

      const BASE_XP_PER_RUN = 100;
      const tierMultiplier = roll === 20 ? 3.0 : roll === 1 ? 3.0 : 1.0;
      
      const rawXp = Math.round(BASE_XP_PER_RUN * tierMultiplier * accuracy * diminishingMultiplier);
      xpEarned = Math.max(rawXp, passed ? 5 : 0); // Ensure at least 5 XP for a valid pass if not completely diminished to 0

      daily.clearsCount = (daily.clearsCount || 0) + 1;
      daily.xpEarned += xpEarned;
      state.stats.totalXp += xpEarned;
    }

    await this.saveDailyRecord(userId, daily);

    const oldLevel = state.stats.level;
    const newLevel = this.calculateLevel(state.stats.totalXp);
    const levelUp = newLevel > oldLevel;
    state.stats.level = newLevel;

    await this.saveGameState(userId, state);
    await this.updateLeaderboards(userId, dateStr, daily.bestScore, state.stats.totalXp);

    return {
      xpEarned,
      newStats: state.stats,
      levelUp
    };
  }

  private calculateLevel(totalXp: number): number {
    let level = 1;
    for (let i = 1; i <= MAX_LEVEL; i++) {
      const required = XP_PER_LEVEL[i] || (i * 1000);
      if (totalXp >= required) {
        level = i;
      } else {
        break;
      }
    }
    return level;
  }

  private async updateLeaderboards(userId: string, dateStr: string, score: number, xp: number): Promise<void> {
    const dailyKey = this.leaderboardKey('daily', dateStr);
    await this.redis.zAdd(dailyKey, { member: userId, score });

    const weekStr = this.getWeekString(dateStr);
    const weeklyKey = this.leaderboardKey('weekly', weekStr);
    await this.redis.zAdd(weeklyKey, { member: userId, score });

    const allTimeKey = this.leaderboardKey('alltime', 'global');
    await this.redis.zAdd(allTimeKey, { member: userId, score: xp });
  }

  private getWeekString(dateStr: string): string {
    const d = new Date(dateStr);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - d.getDay());
    return d.toISOString().split('T')[0];
  }

  async getLeaderboard(type: 'daily' | 'weekly' | 'alltime', dateStr: string, limit = 10): Promise<LeaderboardEntry[]> {
    let key = '';
    if (type === 'daily') {
      key = this.leaderboardKey('daily', dateStr);
    } else if (type === 'weekly') {
      key = this.leaderboardKey('weekly', this.getWeekString(dateStr));
    } else {
      key = this.leaderboardKey('alltime', 'global');
    }

    const results = await this.redis.zRange(key, 0, limit - { count: limit }.count ? limit - 1 : limit - 1, {
      by: 'rank',
      reverse: true
    });

    const entries: LeaderboardEntry[] = [];
    for (let i = 0; i < results.length; i++) {
      const item = results[i];
      entries.push({
        rank: i + 1,
        userId: item.member,
        score: item.score,
        username: `Bard_${item.member.slice(-4)}`
      });
    }
    return entries;
  }

  async getTipJar(): Promise<TavernTipJar> {
    const raw = await this.redis.get(this.tipJarKey());
    if (!raw) {
      return { totalTips: 0, contributorsCount: 0, buffActive: false };
    }
    try {
      return JSON.parse(raw) as TavernTipJar;
    } catch {
      return { totalTips: 0, contributorsCount: 0, buffActive: false };
    }
  }

  async contributeTipJar(userId: string, amount: number): Promise<TavernTipJar> {
    const jar = await this.getTipJar();
    jar.totalTips += amount;
    jar.contributorsCount += 1;
    if (jar.totalTips >= 1000) {
      jar.buffActive = true;
    }
    await this.redis.set(this.tipJarKey(), JSON.stringify(jar));
    return jar;
  }
}