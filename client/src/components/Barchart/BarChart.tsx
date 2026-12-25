import './BarChart.css';

interface BarChartProps {
  ratings: number[];
}

const ROWS = [
  { label: 'Awesome 5', color: '#7ff6c3' },
  { label: 'Great 4', color: '#fbbf24' },
  { label: 'Good 3', color: '#fff170' },
  { label: 'OK 2', color: '#f2994a' },
  { label: 'Awful 1', color: '#ff9c9c' },
] as const;

const BarChart: React.FC<BarChartProps> = ({ ratings }) => {
  const maxVotes = Math.max(...ratings, 1);

  return (
    <ul className="rating-bar-chart" aria-label="Rating distribution">
      {ROWS.map((row, index) => {
        const count = ratings[index] ?? 0;
        const widthPct = count > 0 ? Math.max((count / maxVotes) * 100, 2) : 0;
        return (
          <li
            key={row.label}
            className="rating-bar-chart__row"
            aria-label={`${row.label}: ${count} ${count === 1 ? 'review' : 'reviews'}`}
          >
            <span className="rating-bar-chart__label" aria-hidden="true">
              {row.label}
            </span>
            <div className="rating-bar-chart__track" aria-hidden="true">
              <div
                className="rating-bar-chart__fill"
                style={{ width: `${widthPct}%`, backgroundColor: row.color }}
              />
            </div>
            <span className="rating-bar-chart__count" aria-hidden="true">
              {count}
            </span>
          </li>
        );
      })}
    </ul>
  );
};

export default BarChart;
