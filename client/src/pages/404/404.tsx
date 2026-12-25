import React from 'react';
import { useNavigate } from 'react-router-dom';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import './404.css';
import notFoundImage from '../../assets/404.webp';

const NotFound: React.FC = () => {
  useDocumentTitle('Page Not Found');
  const navigate = useNavigate();

  return (
    <div className="not-found-wrapper">
      <main className="not-found-content">
        <img
          src={notFoundImage}
          alt="404 Not Found"
          width={600}
          height={351}
          className="not-found-img"
        />

        <h1 className="not-found-title">404</h1>
        <p className="not-found-text">
          The page you are looking for has been moved or doesn't exist.
        </p>
        <button type="button" onClick={() => navigate('/')} className="primary-btn">
          Return Home
        </button>
      </main>
    </div>
  );
};

export default NotFound;
