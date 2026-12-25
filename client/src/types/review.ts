export type VoteType = 'up' | 'down';

// A review as the detail and rating pages display it
export interface ReviewItem {
  id: string;
  rating: number;
  comment: string;
  date: string;
  editedAt: string | null;
  playAgain: boolean;
  recommend: boolean;
  contentType: string;
  isOwner: boolean;
  upvotes: number;
  downvotes: number;
  userVote: VoteType | null;
}

export interface ReviewVoteState {
  upvotes: number;
  downvotes: number;
  userVote: VoteType | null;
}

export interface CharacterReviewStats {
  totalReviews: number;
  roundedAverage: number;
  dynamicRatings: number[];
  playAgainPercent: number;
  recommendPercent: number;
}
