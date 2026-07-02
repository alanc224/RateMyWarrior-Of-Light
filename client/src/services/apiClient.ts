import axios from 'axios';
const environment = import.meta.env.VITE_ENVIRONMENT;

// API client for character scraping (no timeout - scraping can take a while)
export const apiClient = axios.create({
  baseURL: environment,
  timeout: 0, // No timeout for scraping
  headers: {
    'Content-Type': 'application/json',
  }
});

// Log requests and responses
apiClient.interceptors.request.use(
  (config) => {
    return config;
  }
);

apiClient.interceptors.response.use(
  (response) => {
    return response;
  },
  (error) => {
    console.error('API Error:', error.message);
    return Promise.reject(error);
  }
);