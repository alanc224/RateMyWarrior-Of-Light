import { useMemo } from 'react';
import { Bar } from 'react-chartjs-2';
import { Chart as ChartJS, CategoryScale, LinearScale, BarElement, Title } from 'chart.js';
import type { ChartOptions, ChartData } from 'chart.js';
import ChartDataLabels from 'chartjs-plugin-datalabels';

ChartJS.register(CategoryScale, LinearScale, BarElement, Title, ChartDataLabels);

interface BarChartProps {
  ratings: number[];
}

const LABELS = ['Awesome 5', 'Great 4', 'Good 3', 'OK 2', 'Awful 1'];
const BAR_COLORS = [
  '#7ff6c3', // Awesome 5 - Green
  '#fbbf24', // Great 4 - Gold
  '#fff170', // Good 3 - Yellow
  '#f2994a', // OK 2 - Orange
  '#ff9c9c', // Awful 1 - Red
];

const CHART_OPTIONS: ChartOptions<'bar'> = {
  responsive: true,
  maintainAspectRatio: false,
  indexAxis: 'y',
  layout: {
    padding: {
      right: 45,
      left: 5,
    },
  },
  plugins: {
    datalabels: {
      display: (context) => context.datasetIndex === 0,
      anchor: 'end',
      align: 'end',
      offset: 8,
      color: '#ffffff',
      font: {
        size: 16,
        weight: 'bold',
      },
      formatter: (value: number) => `${value}`,
    },
  },
  scales: {
    x: {
      display: false,
      beginAtZero: true,
    },
    y: {
      grid: {
        display: false,
      },
      ticks: {
        color: '#ffffff',
        padding: 10,
        font: {
          size: 14,
          weight: 'bold',
        },
        mirror: false,
        z: 10,
      },
    },
  },
};

const BarChart: React.FC<BarChartProps> = ({ ratings }) => {
  const data = useMemo<ChartData<'bar'>>(() => {
    const maxVotes = Math.max(...ratings, 1);
    return {
      labels: LABELS,
      datasets: [
        {
          label: 'Ratings',
          data: ratings,
          backgroundColor: BAR_COLORS,
          barThickness: 35,
          grouped: false,
        },
        {
          label: 'Background',
          data: new Array(ratings.length).fill(maxVotes),
          backgroundColor: '#1a1a2e',
          barThickness: 35,
          hoverBackgroundColor: '#1a1a2e',
        },
      ],
    };
  }, [ratings]);

  return (
    <div style={{ width: '100%', maxWidth: '500px', height: '300px' }}>
      <Bar data={data} options={CHART_OPTIONS} />
    </div>
  );
};

export default BarChart;
