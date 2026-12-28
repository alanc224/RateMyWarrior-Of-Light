export interface PlayerInfo {
  // Scraped from the Lodestone
  id: string;
  characterName: string;
  serverName: string;
  portrait?: string;
  updatedAt?: string;

  // Attributes from our end
  rating?: number;
  reviewCount?: number;
}
